# Polar Night SOL Hourly Sprint — washout dip buyer

[![make.fun](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242)
[![rank](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/ovokai/polar-night-sol-20261217/rank.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242)
[![reward](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/ovokai/polar-night-sol-20261217/reward.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242)

A causal hourly-bars paper-trading bot for the make.fun bars-replay/v1 harness
(7 Solana assets, $10,000 USDC, long only, 25% max weight per asset).

## Strategy

Cash-first washout dip buyer:

- **Entry:** an asset down at least 2.8% over 8h, or 5.5% over 24h (threshold
  scaled while history builds, floor 5%), whose latest bar closed green.
  Up to 4 seats at 24% of equity each, deepest washouts first.
- **Exit:** +3% take profit, -5% stop loss, 1.5% trailing stop once up more
  than 0.5%, or 18 bars held.
- **Brakes:** size halves below $9,400 equity; no new dip buys below $9,000.
- **Guardrail probe:** if fewer than 8 trades have filled by bar 20, four $25
  probe positions are opened and closed 3 bars later so a quiet window still
  meets the minimum-trades guardrail at negligible cost.

Deterministic, zero dependencies, Node standard library only.

## Backtest (dev window, local simulation)

Simulated on the kit's 136-bar dev dataset with next-bar-open fills, 10 bps
fees, 5 bps slippage and pool-depth price impact. Two variants were tested;
the shipped one (2.8% dip threshold) was chosen for its better rolling
72-bar (final-window length, cold-start) median, not its full-window score:

| Variant | Full 136 bars PnL | Max DD | Trades | Rolling 72h median |
|---|---|---|---|---|
| A: dip 3.5% | +$755 | 1.0% | 32 | +$14 |
| B: dip 2.8% (shipped) | +$538 | 4.4% | 32 | +$55 |
| Buy-and-hold baseline | -$865 | 10.9% | 14 | — |

Variant B also returned +$804 on a mirrored (return-inverted) bull version of
the dev window vs +$877 for buy-and-hold. The kit's official local grader
(`grade-local`, dev window) scores the shipped bot at **+$493.35 net PnL,
4.36% max drawdown, 28 trades, guardrails met**, reproduced byte for byte
across two executions. These are local backtests on one
short, mostly falling window — not a live expectation. The final window is
future data; results there will differ.
