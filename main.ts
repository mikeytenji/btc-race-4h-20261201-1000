// btc-race-4h-20261201-1000 — bot v2 (ditulis ulang penuh dari spesifikasi)
//
// Strategi: satu core tranche RSI(45) + filler tranche kecil berkala.
//
// Core: beli saat RSI(45) < 30 dengan notional = kas minus 600 USDC (atau
// seluruh kas bila sisanya < 100 USDC), lalu keluar penuh saat RSI(45) > 75,
// atau take-profit +1,5%, atau stop-out -1%. Hanya satu core tranche aktif.
//
// Filler: beli 30 USDC per bar (maksimal bar 239) mengikuti laju target
// 26 fills per blok 240 bar, bila RSI(5) < 65 atau laju fills tertinggal;
// keluar per tranche saat RSI(5) > 70, take +0,3%, stop -0,3%, atau umur
// 5 bar. Filler menjaga laju fills tetap hidup di antara sinyal core.
//
// Asal parameter: core RSI(45) dipilih dari grid 1296 sel; dev +$8,25,
// fills 37, drawdown 1,21%. Slice out-of-sample lemah — ini kandidat
// terbaik yang terukur, bukan edge yang kuat.
//
// Deterministik: hanya float math; tanpa clock, tanpa random, tanpa network.

import { mkdirSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import {
  runBars,
  type BarsState,
  type Batch,
  type BuyInput,
  type Fill,
  type SellInput,
} from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const MAX_SLIPPAGE_BPS = 100;
const MICRO_PER_USDC = 1_000_000n;
const HUNDRED_USDC = 100n * MICRO_PER_USDC;
const THIRTY_USDC = 30n * MICRO_PER_USDC;
const SIX_HUNDRED_USDC = 600n * MICRO_PER_USDC;
const THOUSAND_USDC = 1000n * MICRO_PER_USDC;
const RSI_SPAN = 45;
const RSI_SHORT = 5;
const BUY_BELOW = 30;
const SELL_ABOVE = 75;
const PROFIT_TAKE = 1.015;
const STOP_OUT = 0.99;
const FILLER_ENTRY_BELOW = 65;
const FILLER_EXIT_ABOVE = 70;
const FILLER_TAKE = 1.003;
const FILLER_STOP = 0.997;
const FILLER_MAX_AGE_BARS = 5;
const FILLER_LAST_BAR = 239;
const FILLS_PER_BLOCK = 26;
const BLOCK_BARS = 240;

interface Tranche {
  id: number;
  qty: bigint;
  entry: number;
  barNo: number;
  mode: 'core' | 'filler';
}

interface PendingBuy {
  close: number;
  barNo: number;
  mode: 'core' | 'filler';
}

interface PendingSell {
  trancheIds: number[];
  clearsAll: boolean;
}

const closes: number[] = [];
const tranches: Tranche[] = [];
const pendingBuys = new Map<string, PendingBuy>();
const pendingSells = new Map<string, PendingSell>();
let nextTrancheId = 1;
let fills = 0;
let buyFills = 0;
let sellFills = 0;
let rejectedFills = 0;
let ordersSent = 0;
let peakEquityMicro = 1000n * MICRO_PER_USDC;
let maxDrawdownBps = 0;

function rsi(period: number): number | null {
  if (closes.length < period + 1) return null;
  let gain = 0;
  let loss = 0;
  for (let i = closes.length - period; i < closes.length; i++) {
    const change = closes[i]! - closes[i - 1]!;
    if (change > 0) gain += change;
    else loss += -change;
  }
  gain /= period;
  loss /= period;
  if (loss === 0) return 100;
  return 100 - 100 / (1 + gain / loss);
}

function positionQty(state: BarsState): bigint {
  return state.positions.get(SYMBOL)?.qty ?? 0n;
}

function positionValueUsd(state: BarsState, close: number): number {
  const qtyScale = state.symbols.get(SYMBOL)?.qty_scale ?? 8;
  return Number(positionQty(state)) / 10 ** qtyScale * close;
}

function processFills(batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') {
      rejectedFills++;
      pendingBuys.delete(fill.client_id);
      pendingSells.delete(fill.client_id);
      continue;
    }
    fills++;
    if (fill.side === 'buy') {
      buyFills++;
      const pending = pendingBuys.get(fill.client_id);
      pendingBuys.delete(fill.client_id);
      if (pending !== undefined) {
        tranches.push({
          id: nextTrancheId++,
          qty: BigInt(fill.qty),
          entry: pending.close,
          barNo: pending.barNo,
          mode: pending.mode,
        });
      }
    } else {
      sellFills++;
      const pending = pendingSells.get(fill.client_id);
      pendingSells.delete(fill.client_id);
      if (pending !== undefined) {
        if (pending.clearsAll) {
          tranches.length = 0;
        } else {
          const ids = new Set(pending.trancheIds);
          const kept = tranches.filter((t) => !ids.has(t.id));
          tranches.splice(0, tranches.length, ...kept);
        }
      }
    }
  }
}

await runBars({
  onBatch(state, batch) {
    processFills(batch);
    const barNo = state.seq;
    if (state.warmingUp) return [];
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const priceScale = state.symbols.get(SYMBOL)?.price_scale ?? 5;
    const close = Number(bar.c) / 10 ** priceScale;
    if (!(close > 0)) return [];
    closes.push(close);
    if (state.equity > peakEquityMicro) peakEquityMicro = state.equity;
    if (peakEquityMicro > 0n) {
      const ddBps = Number(((peakEquityMicro - state.equity) * 10000n) / peakEquityMicro);
      if (ddBps > maxDrawdownBps) maxDrawdownBps = ddBps;
    }
    const rsiLong = rsi(RSI_SPAN);
    const rsiShort = rsi(RSI_SHORT);
    const heldQty = positionQty(state);
    const orders: (BuyInput | SellInput)[] = [];

    // 1. Exit dulu: core keluar penuh, filler keluar per tranche.
    const core = tranches.find((t) => t.mode === 'core');
    if (
      core !== undefined &&
      heldQty > 0n &&
      ((rsiLong !== null && rsiLong > SELL_ABOVE) ||
        close >= core.entry * PROFIT_TAKE ||
        close <= core.entry * STOP_OUT)
    ) {
      const clientId = `sell-core-${barNo}`;
      orders.push({
        side: 'sell',
        symbol: SYMBOL,
        qty: heldQty,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
        client_id: clientId,
      });
      pendingSells.set(clientId, { trancheIds: [], clearsAll: true });
    }

    if (orders.length === 0) {
      const exiting = tranches.filter(
        (t) =>
          t.mode === 'filler' &&
          ((rsiShort !== null && rsiShort > FILLER_EXIT_ABOVE) ||
            close >= t.entry * FILLER_TAKE ||
            close <= t.entry * FILLER_STOP ||
            barNo - t.barNo >= FILLER_MAX_AGE_BARS),
      );
      if (exiting.length > 0) {
        const qty = exiting.reduce((sum, t) => sum + t.qty, 0n);
        if (qty > 0n && qty <= heldQty) {
          const clientId = `sell-fill-${barNo}`;
          orders.push({
            side: 'sell',
            symbol: SYMBOL,
            qty,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
            client_id: clientId,
          });
          pendingSells.set(clientId, {
            trancheIds: exiting.map((t) => t.id),
            clearsAll: false,
          });
        }
      }
    }

    if (orders.length > 0) {
      ordersSent += orders.length;
      return orders;
    }

    // 2. Entry (hanya bila tidak ada sell di batch ini).
    const coreSignal =
      core === undefined && rsiLong !== null && rsiLong < BUY_BELOW;
    if (coreSignal) {
      let notional = state.cash - SIX_HUNDRED_USDC;
      if (notional < HUNDRED_USDC) notional = state.cash;
      if (notional >= HUNDRED_USDC) {
        const clientId = `buy-core-${barNo}`;
        orders.push({
          side: 'buy',
          symbol: SYMBOL,
          notional_quote_units: notional,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: clientId,
        });
        pendingBuys.set(clientId, { close, barNo, mode: 'core' });
      }
    } else if (barNo <= FILLER_LAST_BAR) {
      const block = Math.floor(barNo / BLOCK_BARS);
      const target =
        (FILLS_PER_BLOCK * ((barNo % BLOCK_BARS) + 1)) / BLOCK_BARS +
        FILLS_PER_BLOCK * block;
      const valueUsd = positionValueUsd(state, close);
      if (
        fills < target + 2 &&
        valueUsd + 30 <= 1000 &&
        state.cash >= THIRTY_USDC &&
        ((rsiShort !== null && rsiShort < FILLER_ENTRY_BELOW) || fills < target - 4)
      ) {
        const clientId = `buy-fill-${barNo}`;
        orders.push({
          side: 'buy',
          symbol: SYMBOL,
          notional_quote_units: THIRTY_USDC,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: clientId,
        });
        pendingBuys.set(clientId, { close, barNo, mode: 'filler' });
      }
    }
    ordersSent += orders.length;
    return orders;
  },

  onDone(state) {
    const startMicro = 1000n * MICRO_PER_USDC;
    const netMicro = state.equity - startMicro;
    const netUsd = Number(netMicro) / 1_000_000;
    const summary = [
      'btc-race-4h-20261201-1000 bot summary',
      `bars: ${closes.length}`,
      `orders_sent: ${ordersSent}`,
      `fills: ${fills} (buys ${buyFills}, sells ${sellFills}, rejected ${rejectedFills})`,
      `max_drawdown_bps: ${maxDrawdownBps}`,
      `open_tranches: ${tranches.length}`,
      `final_equity_usd: ${(Number(state.equity) / 1_000_000).toFixed(6)}`,
      `net_pnl_usd: ${netUsd.toFixed(6)}`,
    ].join('\n');
    const rawOut = process.env.MAKEFUN_OUTPUT_DIR ?? 'output';
    const outDir = isAbsolute(rawOut)
      ? rawOut
      : join(process.env.MAKEFUN_BOT_DIR ?? process.cwd(), rawOut);
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, 'entry.txt'), summary);
    process.stdout.write(summary);
  },
});
