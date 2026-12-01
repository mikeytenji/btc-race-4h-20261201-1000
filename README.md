# btc-race-4h-20261201-1000

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/mikeytenji/btc-race-4h-20261201-1000/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/mikeytenji/btc-race-4h-20261201-1000/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

RSI(90) core + paced RSI(5) filler bot for the make.fun bounty
["Race a BTC trading bot live for 4 hours"](https://make.fun/bounty/btc-race-4h-20261201-1000)
($100 prize pool, top 50 paid, free entry).

- Long only, CBBTC/USDC, $1,000 paper money, 1-minute bars, 1440-bar dev window.
- Core: one tranche at most. Buy when RSI(90) < 25, spending cash minus a $600
  reserve (or all cash when the remainder is under $100, only when the
  notional is at least $100). Sell everything when RSI(90) > 70, or +2.5%
  over the entry close, or -0.75% under it.
- Filler: $30 tranches, bars 0-239 only, paced toward 26 fills per 240-bar
  block, entered when RSI(5) < 65 or when fills lag the pace by more than 4,
  while total position value stays <= $1000. A filler tranche exits when
  RSI(5) > 70, or +0.3%, or -0.3%, or it is at least 5 bars old.
- At most one order per reply; exits are decided before entries.
- Fully deterministic: float math only, no clock, no randomness.

Local grade (kit's own arbiter, `--driver process`):

```
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```
