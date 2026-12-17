// TIDEPOOL — a washout-harvest bot for a 72-bar hourly final.
//
// The scoring shape decides the design: rank is net PnL, and a paid
// place additionally needs PnL strictly above equal-weight
// buy-and-hold. So this bot lives at two extremes and nowhere between.
// In ordinary tape it is nearly flat — two half-percent probes, 1% of
// equity in total, just enough footprint to keep the fill count past
// the eight-trade guardrail and to stay priced in. When the whole
// market has genuinely washed out it floods in: four names at 24% of
// equity each, 96% invested, harvesting the snap-back, then drains
// back to the probes. Like a tidepool: still water, then the tide.
//
// Which names: downside stretch over the last 30 bars — accumulated
// log return divided by the volatility of those same bars — so a calm
// name down 3% does not outrank a wild name down 6%. The most
// stretched names get the probes, and the same ranking picks the
// basket. Ties break on symbol name, never on iteration luck.
//
// The flood needs two confirmations, not one. The equal-weight tape
// must be down more than 4.5% over 24 bars, AND at least five of the
// seven symbols must individually be down more than 2.25% over the
// same span. The breadth leg is new in this revision: a single-name
// collapse can drag the average through the trigger while the rest of
// the market is fine, and that is exactly the dip that keeps falling.
// On the sign-mirrored dev tape the breadth leg cut the loss by about
// a third at no cost anywhere else.
//
// Exits from the basket, tested in this order each bar:
//   1. Per-name take-profit: any basket name up more than 8% from its
//      decision-bar anchor is sold outright while the rest ride. One
//      name spiking early should not force the whole basket out, nor
//      be given back waiting for the tape-level exit.
//   2. Snap exit: the tape up more than 2.5% over the last 6 bars —
//      a fast mean-reversion is banked, not ridden. This replaces a
//      slower 12-bar/+2% exit; across rolling 72-bar windows the
//      6-bar version harvested more and roughly halved drawdown.
//   3. Loss exit: basket marked 5% under its entry basis, then a
//      12-bar sit-out so a continuing crash is not re-bought at once.
//   4. Time stop at 24 bars, a third of the final window, so capital
//      is never still parked when the end flatten arrives.
// After a snap exit, a later dip that re-satisfies the washout test
// floods again: one long flush is harvested in slices, and each
// slice re-tests breadth, so a second flood needs a second washout.
//
// Sizing came from a grid of roughly 700 variants around the previous
// revision (4x22% basket, -4%/24h trigger, 12-bar/+2% exit, 1%
// probes), each scored on the full dev window, both halves, first
// and last 72 bars, rolling 72-bar windows, a flat tape, a mirrored
// tape and synthetic drift tapes. Findings that shaped this file:
//   - 96% invested beat 88% on every dev slice and rolling average;
//     98% (4x24.5%) was better still on paper but leaves only half a
//     point under the 25% per-name cap at fill time, so 24% a name
//     is where it stops — one full point of headroom for drift
//     between decision close and fill open.
//   - A -3.5% washout trigger roughly doubled the worst rolling
//     window; -5% missed harvests entirely in the last 72 bars.
//     -4.5% sits between, on a plateau (-4% and -4.75% score close).
//   - Halving the probes to 0.5% improved every slice: their job is
//     fills, not PnL, and smaller probes bleed less while waiting.
//     Probes off entirely failed the trade guardrail on flat tape.
//   - A momentum "drift gear" for up tapes was tested at four sizes
//     and rejected again: it bought local tops, hurt the mirrored
//     tape badly, and even at 22% a name still finished far below
//     buy-and-hold on a straight-up synthetic — it cannot win the
//     regime it was built for, so the accepted cost stands: this
//     bot trails buy-and-hold through a clean rally and makes its
//     money on down, flat and choppy finals, where the baseline is
//     deeply negative and easy to beat.
//
// Dev numbers (solana-bars-1h-01-dev, 136 bars, $10,000 start, local
// replay with next-open fills, 10bp fee, 5bp slippage, pool impact):
// +$971.65 net, 1.15% max drawdown, 56 trades, no rejected orders,
// buy-and-hold -$869.34. Rolling 72-bar windows (step 4): average
// +$123, worst -$69, beat buy-and-hold in 14 of 17, at least 14
// trades in every window. Flat 72-bar tape: -$0.92 across 10 trades.
//
// Determinism: every decision is a pure function of closes already
// shown. Warm-up bars count as history; trading opens at the first
// scored bar; short history shrinks the lookbacks. No clock, no
// environment, no randomness. One protocol wrinkle shapes the order
// builder: sale proceeds cannot fund buys in the same reply, so a
// target cash cannot cover today is remembered and finished tomorrow.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

// All tuning in one place. Weights and returns are fractions of
// equity / plain returns; spans and cadences count bars.
const CFG = {
  // Resting probes.
  probeCount: 2,
  probeWeight: 0.005,
  probeRefreshBars: 12,
  probeBankAt: 0.02, // sell a probe up this much from its anchor
  probeCutAt: 0.03, // sell a probe down this much from its anchor
  // Stretch ranking lookback.
  stretchBars: 30,
  // Washout trigger: tape drop over the span, plus breadth.
  washSpan: 24,
  washDrop: -0.045,
  washBreadth: 5, // of 7 symbols down more than half the drop
  // Harvest basket.
  basketCount: 4,
  basketWeight: 0.24,
  nameTakeAt: 0.08, // per-name take-profit inside the basket
  snapSpan: 6,
  snapRise: 0.025,
  basketStopAt: 0.05,
  basketMaxBars: 24,
  sitOutBars: 12,
  // Guardrail insurance and slippage allowances.
  fillFloor: 10,
  buySlipBps: 600,
  sellSlipBps: 10_000,
} as const;

type Gear = 'still' | 'flood';

// Run state, derived only from batches already answered. `closes`
// holds each symbol's close in USDC by sequence number, warm-up
// included; a symbol not seen yet leaves a null hole.
const closes = new Map<string, Array<number | null>>();
const probeAnchor = new Map<string, number>();
const basketAnchor = new Map<string, number>();
let gear: Gear = 'still';
let deferredTarget: Map<string, number> | null = null;
let lastProbeRefresh = -99;
let fillsSeen = 0;
let floodStartBar = -99;
let floodBasisUsd = 0;
let sitOutUntilBar = -1;

function closeAt(symbol: string, seq: number): number | null {
  const rows = closes.get(symbol);
  if (rows === undefined || seq < 0 || seq >= rows.length) return null;
  const v = rows[seq];
  return v === undefined ? null : v;
}

function quoteUnit(state: BarsState): number {
  return 10 ** state.hello.capital.quote_scale;
}

function equityUsd(state: BarsState): number {
  return Number(state.equity) / quoteUnit(state);
}

// Downside stretch: log return accumulated over up to `stretchBars`
// bars, scaled by those bars' volatility and the square root of the
// span. More negative = more oversold. Short or holey history scores
// zero rather than guessing; the additive term in the denominator
// keeps a dead-flat series from exploding the score.
function stretchScore(symbol: string, seq: number): number {
  const span = Math.min(CFG.stretchBars, seq);
  if (span < 2) return 0;
  let drift = 0;
  const steps: number[] = [];
  for (let i = seq - span + 1; i <= seq; i++) {
    const here = closeAt(symbol, i);
    const prev = closeAt(symbol, i - 1);
    if (here === null || prev === null || here <= 0 || prev <= 0) return 0;
    const step = Math.log(here / prev);
    steps.push(step);
    drift += step;
  }
  const mean = drift / steps.length;
  let sq = 0;
  for (const step of steps) sq += (step - mean) ** 2;
  const vol = Math.sqrt(sq / steps.length);
  return drift / (vol * Math.sqrt(span) + 0.002);
}

// Equal-weight return of the universe over the last `span` bars,
// counting only symbols priced at both ends; the window shrinks to
// whatever history exists.
function tapeReturn(state: BarsState, seq: number, span: number): number {
  const look = Math.min(span, seq);
  if (look < 1) return 0;
  let total = 0;
  let n = 0;
  for (const entry of state.hello.symbols) {
    const now = closeAt(entry.symbol, seq);
    const then = closeAt(entry.symbol, seq - look);
    if (now !== null && then !== null && then > 0) {
      total += now / then - 1;
      n++;
    }
  }
  return n === 0 ? 0 : total / n;
}

// How many symbols are individually down more than half the washout
// drop over the washout span — the breadth leg of the trigger.
function breadthDown(state: BarsState, seq: number): number {
  let down = 0;
  for (const entry of state.hello.symbols) {
    const now = closeAt(entry.symbol, seq);
    const then = closeAt(entry.symbol, seq - CFG.washSpan);
    if (now !== null && then !== null && then > 0 && now / then - 1 < CFG.washDrop / 2) {
      down++;
    }
  }
  return down;
}

// Universe ordered most-oversold first; only symbols priced on this
// bar are eligible, equal scores fall back to name order.
function oversoldRanking(state: BarsState, seq: number): string[] {
  const scored: Array<{ symbol: string; score: number }> = [];
  for (const entry of state.hello.symbols) {
    if (closeAt(entry.symbol, seq) === null) continue;
    scored.push({ symbol: entry.symbol, score: stretchScore(entry.symbol, seq) });
  }
  scored.sort((x, y) => (x.score !== y.score ? x.score - y.score : x.symbol < y.symbol ? -1 : 1));
  return scored.map((row) => row.symbol);
}

// The weight map the current gear wants to hold.
function desiredWeights(state: BarsState, seq: number): Map<string, number> {
  const order = oversoldRanking(state, seq);
  const count = gear === 'flood' ? CFG.basketCount : CFG.probeCount;
  const weight = gear === 'flood' ? CFG.basketWeight : CFG.probeWeight;
  const target = new Map<string, number>();
  for (const symbol of order.slice(0, count)) target.set(symbol, weight);
  return target;
}

// Turn a desired weight map into this bar's orders. Sells first: a
// holding absent from the target is sold outright unless it is dust
// (at or under 0.2% of equity — selling would cost more in fees than
// it returns), and an overweight holding is trimmed by the excess
// share. Buys then walk the target in insertion order, each capped
// by cash actually on hand, since same-reply sale proceeds do not
// exist yet. A buy cash cannot fully cover marks a shortfall and the
// whole target is deferred to the next bar. Gaps within `tol` are
// ignored as not worth a fee. Anchors record the decision-bar close
// of every buy, for the probe and per-name exit tests.
function buildOrders(
  state: BarsState,
  seq: number,
  target: Map<string, number>,
  tol: number,
): OrderInput[] {
  const unit = quoteUnit(state);
  const equity = equityUsd(state);
  const minTrade = Math.max(1, Number(BigInt(state.hello.fees.min_notional_quote_units)) / unit);
  if (equity <= 0) return [];

  const heldUsd = new Map<string, number>();
  for (const [symbol, pos] of state.positions) {
    heldUsd.set(symbol, Number(state.value(symbol, pos.qty)) / unit);
  }

  const orders: OrderInput[] = [];
  for (const [symbol, pos] of state.positions) {
    if (pos.qty === 0n) continue;
    const value = heldUsd.get(symbol) ?? 0;
    const want = target.get(symbol) ?? 0;
    if (want === 0) {
      if (value > 0.002 * equity) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: CFG.sellSlipBps });
        probeAnchor.delete(symbol);
      }
    } else if (value > 0 && value / equity - want > tol) {
      const excess = (value - want * equity) / value;
      const qty = (pos.qty * BigInt(Math.floor(excess * 1e9))) / 1_000_000_000n;
      if (qty > 0n) {
        orders.push({ side: 'sell', symbol, qty, max_slippage_bps: CFG.sellSlipBps });
      }
    }
  }

  let cashLeft = Number(state.cash) / unit;
  let short = false;
  for (const [symbol, want] of target) {
    const gap = want - (heldUsd.get(symbol) ?? 0) / equity;
    if (gap <= tol) continue;
    if (cashLeft < minTrade) {
      short = true;
      continue;
    }
    const spend = Math.min(gap * equity, cashLeft);
    if (spend < minTrade) continue;
    orders.push({
      side: 'buy',
      symbol,
      notional_quote_units: BigInt(Math.floor(spend * unit)),
      max_slippage_bps: CFG.buySlipBps,
    });
    cashLeft -= spend;
    const px = closeAt(symbol, seq);
    if (px !== null) {
      probeAnchor.set(symbol, px);
      basketAnchor.set(symbol, px);
    }
    if (spend < gap * equity - 1) short = true;
  }

  deferredTarget = short ? target : null;
  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

await runBars({
  onBatch(state, batch) {
    const seq = batch.seq;

    // Record closes before deciding anything. A symbol with no bar
    // yet records null; a missing bar repeats its last close through
    // the shim's latest-bar view, the same price the shim values it
    // at, so signals and valuation stay consistent.
    for (const entry of state.hello.symbols) {
      let rows = closes.get(entry.symbol);
      if (rows === undefined) {
        rows = [];
        closes.set(entry.symbol, rows);
      }
      const raw = state.close(entry.symbol);
      rows[seq] = raw === null ? null : Number(raw) / 10 ** entry.price_scale;
    }
    for (const fill of batch.fills) {
      if (fill.status === 'filled') fillsSeen++;
    }
    if (state.warmingUp) return [];

    const bar = seq - state.warmupBars;
    const unit = quoteUnit(state);
    const equity = equityUsd(state);

    // A target yesterday's cash could not cover gets first claim on
    // the bar; fresh signals wait until it is settled.
    if (deferredTarget !== null) {
      const target = deferredTarget;
      deferredTarget = null;
      return buildOrders(state, seq, target, 0.003);
    }

    // Resting probes that have run far enough either way close before
    // anything else is considered this bar.
    if (gear === 'still') {
      const exits: OrderInput[] = [];
      for (const [symbol, pos] of state.positions) {
        if (pos.qty === 0n) continue;
        const anchor = probeAnchor.get(symbol);
        const px = closeAt(symbol, seq);
        if (anchor === undefined || px === null || anchor <= 0) continue;
        const move = px / anchor - 1;
        if (move > CFG.probeBankAt || move < -CFG.probeCutAt) {
          exits.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: CFG.sellSlipBps });
          probeAnchor.delete(symbol);
        }
      }
      if (exits.length > 0) return exits;
    }

    // Flooded: per-name take-profits first, then the basket-level
    // exits. A loss exit starts the sit-out; any exit restarts the
    // probe clock so the exit bar itself is the refresh.
    if (gear === 'flood') {
      let heldCount = 0;
      const trims: OrderInput[] = [];
      for (const [symbol, pos] of state.positions) {
        if (pos.qty === 0n) continue;
        heldCount++;
        const anchor = basketAnchor.get(symbol);
        const px = closeAt(symbol, seq);
        if (anchor !== undefined && px !== null && anchor > 0 && px / anchor - 1 > CFG.nameTakeAt) {
          trims.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: CFG.sellSlipBps });
        }
      }
      if (trims.length > 0 && trims.length < heldCount) {
        for (const order of trims) basketAnchor.delete(order.symbol);
        return trims;
      }

      let basketUsd = 0;
      for (const [symbol, pos] of state.positions) {
        basketUsd += Number(state.value(symbol, pos.qty)) / unit;
      }
      const stopped = floodBasisUsd > 0 && basketUsd < floodBasisUsd * (1 - CFG.basketStopAt);
      const snapped = tapeReturn(state, seq, CFG.snapSpan) > CFG.snapRise;
      const stale = bar - floodStartBar >= CFG.basketMaxBars;
      if (snapped || stopped || stale) {
        gear = 'still';
        if (stopped) sitOutUntilBar = bar + CFG.sitOutBars;
        lastProbeRefresh = bar;
        return buildOrders(state, seq, desiredWeights(state, seq), 0.003);
      }
      return [];
    }

    // Washout trigger: full span of history, sit-out over, tape down
    // past the drop and breadth confirming. Entry basis is target
    // notional, not eventual fill value — fills land next bar at the
    // open and the loss exit only needs a stable yardstick. The wider
    // tolerance avoids trimming a topped-up probe on the way in.
    const washedOut =
      seq >= CFG.washSpan &&
      bar > sitOutUntilBar &&
      tapeReturn(state, seq, CFG.washSpan) < CFG.washDrop &&
      breadthDown(state, seq) >= CFG.washBreadth;
    if (washedOut) {
      gear = 'flood';
      floodStartBar = bar;
      const target = desiredWeights(state, seq);
      let totalWeight = 0;
      for (const weight of target.values()) totalWeight += weight;
      floodBasisUsd = totalWeight * equity;
      return buildOrders(state, seq, target, 0.01);
    }

    // Scheduled probe refresh. If it would trade nothing while the
    // fill count is still thin, force a one-for-one swap: sell the
    // held name that now ranks least stretched and defer its
    // replacement to the next bar, when the proceeds exist.
    if (bar - lastProbeRefresh >= CFG.probeRefreshBars) {
      lastProbeRefresh = bar;
      const orders = buildOrders(state, seq, desiredWeights(state, seq), 0.003);
      if (orders.length === 0 && bar >= 12 && fillsSeen < CFG.fillFloor) {
        const order = oversoldRanking(state, seq);
        const held = new Set<string>();
        for (const [symbol, pos] of state.positions) {
          if (pos.qty > 0n) held.add(symbol);
        }
        const sellSymbol = [...order].reverse().find((symbol) => held.has(symbol));
        const buySymbol = order.find((symbol) => !held.has(symbol));
        if (sellSymbol !== undefined && buySymbol !== undefined) {
          const target = new Map<string, number>();
          for (const symbol of held) {
            if (symbol !== sellSymbol) target.set(symbol, CFG.probeWeight);
          }
          target.set(buySymbol, CFG.probeWeight);
          deferredTarget = target;
          const pos = state.positions.get(sellSymbol)!;
          return [{ side: 'sell', symbol: sellSymbol, qty: pos.qty, max_slippage_bps: CFG.sellSlipBps }];
        }
      }
      return orders;
    }

    return [];
  },
});
