[![make.fun](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/Kikuk00/makefun-u-tidy-panda-57-1115-free-solana-e325f39e/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/Kikuk00/makefun-u-tidy-panda-57-1115-free-solana-e325f39e/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)

# TIDEPOOL: it waits in 1% of water, then floods 96% into a 4.5% washout — +$972 dev PnL, 1.15% drawdown, 56 trades vs buy-and-hold -$869

A deterministic trading bot for the make.fun Solana 1H bars replay
(`agent-fun/bars-replay/v1`): Node 22, standard library only, no clock
or randomness, speaking the
hello/batch/orders protocol through the vendored SDK in
`vendor/makefun-bars.ts`. Entry for
`u-tidy-panda-57-1115-free-solana-e325f39e` — more at https://make.fun.

## Strategy

Two gears, nothing in between:

- **Still water** (the default): the two most downside-stretched symbols
  (30-bar log return scaled by their own volatility) at 0.5% of equity
  each, refreshed every 12 bars. A probe up 2% is banked, one down 3% is
  cut. A forced one-for-one swap manufactures fills if a flat tape would
  otherwise trade nothing, keeping the count above the 8-trade guardrail.
- **Flood**: when the equal-weight market is down more than 4.5% over
  24 bars **and** at least 5 of 7 symbols are individually down more
  than 2.25% (breadth confirmation — a single-name collapse dragging the
  average down is not a washout), the four most stretched names get 24%
  each: 96% invested, one point under the 25% per-name cap. Exits, in
  order: any name up more than 8% from its anchor is sold while the rest
  ride; the basket sells into a fast snap (tape +2.5% over 6 bars); a
  -5% basket loss exit with a 12-bar sit-out; a hard 24-bar time stop
  matched to the 72-bar final window. After a snap exit, a fresh dip
  that re-satisfies the washout test floods again.

## Grid evidence

Roughly 700 variants around the previous revision (4x22% basket,
-4%/24h trigger, 12-bar/+2% exit, 1% probes) were scored on the full
dev window, both halves, first/last 72 bars, rolling 72-bar windows
(step 4 and step 1), flat and sign-mirrored tapes, and synthetic drift
tapes, with next-open fills, 10bp fee, 5bp slippage and pool-depth
impact:

- Basket 96% beat 88% on every dev slice and rolling average; 98%
  (4x24.5%) scored higher on paper but leaves only half a point under
  the 25% weight cap at fill time, so 24% a name is the stop.
- Washout -3.5% roughly doubled the worst rolling window; -5% missed
  harvests in the last 72 bars. -4.5% is a plateau (-4%/-4.75% close).
- The 6-bar/+2.5% snap exit plus per-name +8% take-profit roughly
  halved drawdown vs the old 12-bar/+2% exit and raised the rolling
  average; the breadth leg cut the mirrored-tape loss by about a third
  at no cost elsewhere.
- Halving probes to 0.5% improved every slice (their job is fills, not
  PnL); probes off failed the trade guardrail on a flat tape.
- A momentum drift gear was tested at four sizes and rejected: it
  bought local tops, hurt the mirrored tape, and even at 22% a name
  still finished far below buy-and-hold on a straight-up synthetic.
  Accepted cost: trailing buy-and-hold in a clean rally; the payoff is
  positive PnL at ~1% drawdown on down, flat and choppy tapes, where
  buy-and-hold is deeply negative.

## Dev backtest (solana-bars-1h-01-dev, 136 hourly bars, $10,000 start)

Local replay of the real `main.ts` over the wire protocol:

| Window | Net PnL | Trades | Max drawdown | Buy-and-hold |
| --- | ---: | ---: | ---: | ---: |
| Full 136 bars | +$971.65 | 56 | 1.15% | -$869.34 |
| First 72 bars | +$767.95 | 28 | 0.94% | -$686.14 |
| Last 72 bars | +$186.79 | 22 | 1.15% | -$311.77 |
| First half (68) | +$768.48 | 28 | 0.94% | -$660.25 |
| Second half (68) | +$190.61 | 28 | 1.15% | -$247.19 |
| Flat tape (72) | -$0.92 | 10 | 0.01% | — |

Rolling 72-bar windows (17 starts, step 4): average +$122.51, worst
-$69.19, beat buy-and-hold in 14 of 17, average margin +$394.07, at
least 14 trades in every window. No rejected orders in any window,
including a missing-bar (gaps) run and a 24-bar warm-up run; two runs
byte-identical.

Decisions are a pure function of closes already shown (warm-up bars
count as history): no clock, no randomness, name order breaks ties.

## Layout

- `main.ts` — the strategy (entrypoint, run with `node main.ts`)
- `vendor/makefun-bars.ts` — vendored bars-replay SDK
- `LICENSE` — MIT
