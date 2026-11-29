// Ballast Rider — a cbBTC bot for the make.fun BTC scalp race (agent-fun/bars-replay/v1).
//
// Design, from measuring the dev window's bars and the replay's cost model (4 bps fee,
// 2 bps slippage and constant-product impact against each bar's pool depth, so a full-size
// round trip costs roughly 26 bps and a $100-250 fill far less):
//
//   * One-minute cbBTC moves are tiny (a few bps) next to those costs, so fast signal
//     trading bleeds. What a long-only bot can actually harvest is drift over tens of
//     minutes. The bot therefore holds a near-full core position and lets the market's
//     trend do the work, instead of trying to scalp noise.
//   * The core is built in slices of at most $250, one per few bars: every bar's pool
//     starts again from its own recorded depth, so slicing the entry across bars pays
//     the small-fill impact several times instead of the full-size impact once.
//   * The race ranks only bots with at least 20 trades on the 4-hour window, so the
//     first 250 batches run an activity program: a $102 slice trades against a 20-bar
//     EMA stretch, at most one slice per 10 bars, with a 13-bar failsafe so the count
//     is reached even in a dead-flat market. A slice buys while the bot is still
//     underweight (it doubles as core building) and sells into strength once the core
//     is in place; each slice is small enough that its round trip costs a few cents.
//   * After batch 250 the program stands down: slices trade only on a ±22 bps stretch
//     from the EMA, at most one per 20 bars, and the core simply rides. On a long
//     window this keeps the cost of staying eligible near zero; on the 4-hour race
//     window the first phase is the whole run.
//
// The bot is deterministic: it reads only the bars and account the harness sends, keeps
// its own EMA from the closes it has seen, and uses no clock, environment or randomness.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

/** Share of equity the core position aims to hold (valued at the latest close). */
const CORE_WEIGHT = 0.97;
/** Largest single ramp-in buy, in USDC: small fills pay small impact. */
const RAMP_SLICE_USDC = 250;
/** Bars to watch before the first order, while the EMA warms up. */
const WARM_BARS = 5;
/** Minimum bars between two ramp-in buys. */
const RAMP_COOLDOWN = 2;
/** Batches the activity program runs for (the race window is 240 bars). */
const ACTIVE_BATCHES = 250;
/** Activity slice size in USDC: just over the $100 minimum a counted trade needs. */
const SLICE_USDC = 102;
/** Bars to wait after an order before the activity program may trade again. */
const SLICE_GAP = 10;
/** Bars after which an activity slice fires even without a deviation signal. */
const SLICE_FORCE = 13;
/** Deviation from the EMA, in bps, that arms an activity slice. */
const SLICE_DEV_BPS = 3;
/** After the active phase, a slice needs this deviation from the EMA, in bps. */
const LATE_DEV_BPS = 22;
/** Bars to wait after an order before a late slice may trade. */
const LATE_GAP = 20;
/** EMA length, in bars, every deviation is measured against. */
const EMA_SPAN = 20;
/** Slippage cap on every order, in bps from the latest close. */
const MAX_SLIPPAGE_BPS = 150;

let quoteUnit = 1_000_000n; // quote units per USDC, set from hello
let minNotional = 100_000_000n; // smallest buy the market takes, set from hello
let quoteScale = 6;
let qtyScale = 8;
let priceScale = 5;

let barsSeen = 0;
let ema = 0; // EMA of the close, in raw price units (float is exact enough and deterministic)
let lastOrderSeq = -1_000_000;

function usdc(n: number): bigint {
  return BigInt(n) * quoteUnit;
}

/** The held quantity of cbBTC, in its raw units. */
function heldQty(state: BarsState): bigint {
  return state.positions.get(SYMBOL)?.qty ?? 0n;
}

/** What a slice of `quote` quote units is in raw cbBTC units at `close`. */
function qtyForQuote(quote: bigint, close: bigint): bigint {
  return (quote * 10n ** BigInt(qtyScale + priceScale)) / (close * 10n ** BigInt(quoteScale));
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  const bar = batch.bars.find((b) => b.symbol === SYMBOL);
  if (bar !== undefined) {
    // A fresh close for cbBTC arrived with this batch: fold it into the EMA.
    const closeRaw = Number(bar.c);
    if (barsSeen === 0) ema = closeRaw;
    else ema = closeRaw * (2 / (EMA_SPAN + 1)) + ema * (1 - 2 / (EMA_SPAN + 1));
    barsSeen += 1;
  }
  if (state.warmingUp || barsSeen < WARM_BARS) return [];

  const close = state.close(SYMBOL);
  if (close === null) return [];
  const qty = heldQty(state);
  const positionValue = state.value(SYMBOL, qty, close);
  const targetValue = (state.equity * BigInt(Math.round(CORE_WEIGHT * 10_000))) / 10_000n;
  const sinceOrder = state.seq - lastOrderSeq;
  const devBps = ((Number(close) / ema) - 1) * 10_000;
  const sliceQuote = usdc(SLICE_USDC);

  const buy = (quote: bigint): OrderInput[] => {
    lastOrderSeq = state.seq;
    return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: quote, max_slippage_bps: MAX_SLIPPAGE_BPS }];
  };
  const sellSlice = (): OrderInput[] => {
    lastOrderSeq = state.seq;
    return [{ side: 'sell', symbol: SYMBOL, qty: qtyForQuote(sliceQuote, close), max_slippage_bps: MAX_SLIPPAGE_BPS }];
  };

  // 1) Build the core: buy the gap to the target weight, one modest slice at a time.
  if (sinceOrder >= RAMP_COOLDOWN && targetValue - positionValue >= minNotional) {
    let amount = targetValue - positionValue;
    const slice = usdc(RAMP_SLICE_USDC);
    if (amount > slice) amount = slice;
    if (amount > state.cash) amount = state.cash;
    if (amount >= minNotional) return buy(amount);
  }

  // 2) The activity program of the first ACTIVE_BATCHES batches, then the quiet one.
  const active = state.seq - state.warmupBars < ACTIVE_BATCHES;
  if (active) {
    const armed = Math.abs(devBps) >= SLICE_DEV_BPS && sinceOrder >= SLICE_GAP;
    const forced = sinceOrder >= SLICE_FORCE;
    if (armed || forced) {
      // Underweight, a slice is a buy: it builds the core and counts as a trade.
      // At the target weight, a slice sells into strength instead.
      if (state.cash >= sliceQuote && positionValue < targetValue - sliceQuote && devBps <= SLICE_DEV_BPS) return buy(sliceQuote);
      if (qty > 0n && positionValue >= 2n * sliceQuote && devBps >= -SLICE_DEV_BPS) return sellSlice();
      if (state.cash >= sliceQuote && positionValue < targetValue) return buy(sliceQuote);
    }
  } else if (sinceOrder >= LATE_GAP) {
    if (devBps >= LATE_DEV_BPS && qty > 0n && positionValue >= 2n * sliceQuote) return sellSlice();
    if (devBps <= -LATE_DEV_BPS && state.cash >= sliceQuote && positionValue < targetValue) return buy(sliceQuote);
  }
  return [];
}

await runBars({
  onHello(state) {
    quoteScale = state.hello.capital.quote_scale;
    quoteUnit = 10n ** BigInt(quoteScale);
    minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const sym = state.symbols.get(SYMBOL);
    if (sym !== undefined) {
      qtyScale = sym.qty_scale;
      priceScale = sym.price_scale;
    }
  },
  onBatch(state, batch) {
    return onBatch(state, batch);
  },
});
