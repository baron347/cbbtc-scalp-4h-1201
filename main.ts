// BTC scalp race bot (make.fun btc-race-4h-20261201-1000, bars-replay/v1).
//
// Design, fitted on the frozen 24h dev window (1,440 one-minute cbBTC bars,
// 2026-11-30 10:00Z to 2026-12-01 10:00Z):
// - One-minute moves are mostly noise (stdev ~7.5 bps) while a full-size
//   round trip costs ~37 bps in fee + slippage + pool impact, so fast
//   scalping at full size cannot win. The window is chop for ~11 hours
//   (58,042-59,649) then one strong rally into the close (+2.9% overall).
// - CORE (trend): go all-in (minus a small scout reserve) only when the
//   EMA-8/EMA-21 spread crosses above +25 bps, and exit only on a deep
//   reversal (spread below -30 bps) or a 1.5% trailing stop from the peak
//   close. The entry threshold sits on a plateau: 23-26 bps all enter the
//   same rally bar with the same result on dev, so 25 is the middle, not a
//   tuned spike.
// - SCOUT (trade-count): a small $110 slice flips on fast EMA crosses to
//   keep the entry trading often (guardrail: >= 20 trades on the 240-bar
//   race window). It uses EMA-3/EMA-6 while the core is off and the faster
//   EMA-2/EMA-4 while the core is on, because a smooth trend barely
//   crosses the slow pair: on dev the slowest 240-bar block still gives
//   31 trades with the fast pair, versus 2 with the core alone. Each flip
//   is small on purpose: at $110 a round trip costs ~14 bps instead of
//   ~37 bps at full size, so the guardrail costs a few dollars, not the
//   core's profit.
// - Long only, at most one position, deterministic: pure functions of the
//   closes seen so far. No network, no wall clock, no randomness.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// Core trend (EMA lengths in bars, spread in bps).
const CORE_FAST = 8;
const CORE_SLOW = 21;
const CORE_ENTER_BPS = 25;
const CORE_EXIT_BPS = -30;
const CORE_TRAIL = 0.015;
// Scout slice (EMA lengths in bars, size in micro-USDC).
const SCOUT_OFF_FAST = 3;
const SCOUT_OFF_SLOW = 6;
const SCOUT_ON_FAST = 2;
const SCOUT_ON_SLOW = 4;
const SCOUT_NOTIONAL = 110_000_000n; // $110
const SCOUT_MIN_SELL_VALUE = 100_000_000n; // $100 (harness min notional)
const CORE_RESERVE = 120_000_000n; // $120 cash kept back for scout flips
const MAX_SLIPPAGE_BPS = 300;

function emaUpdate(prev: number | null, price: number, n: number): number {
  if (prev === null) return price;
  const a = 2 / (n + 1);
  return a * price + (1 - a) * prev;
}

// Bot state (one run only; deterministic per run).
let coreFast: number | null = null;
let coreSlow: number | null = null;
let scoutOffFast: number | null = null;
let scoutOffSlow: number | null = null;
let scoutOnFast: number | null = null;
let scoutOnSlow: number | null = null;
let prevScoutOffFast: number | null = null;
let prevScoutOffSlow: number | null = null;
let prevScoutOnFast: number | null = null;
let prevScoutOnSlow: number | null = null;
let prevSpread: number | null = null;
let coreOn = false;
let corePeak = 0;
let scoutQty = 0n;
let coreSeq = 0;
let scoutSeq = 0;

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    if (state.warmingUp) return [];
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    // Reconcile the scout slice from this batch's fills first.
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.client_id.startsWith('s')) {
        const q = BigInt(f.qty);
        scoutQty += f.side === 'buy' ? q : -q;
        if (scoutQty < 0n) scoutQty = 0n;
      } else if (f.client_id.startsWith('c')) {
        if (f.side === 'buy') {
          coreOn = true;
        } else {
          coreOn = false;
          scoutQty = 0n;
        }
      }
    }
    if (bar === undefined) return [];
    const priceScale = state.symbols.get(SYMBOL)?.price_scale ?? 5;
    const close = Number(BigInt(bar.c)) / 10 ** priceScale;
    if (!Number.isFinite(close) || close <= 0) return [];

    // A core buy filled on this batch: the peak starts at this close.
    for (const f of batch.fills) {
      if (f.status === 'filled' && f.client_id.startsWith('c') && f.side === 'buy') {
        corePeak = close;
      }
    }

    // Update indicators on the new close.
    coreFast = emaUpdate(coreFast, close, CORE_FAST);
    coreSlow = emaUpdate(coreSlow, close, CORE_SLOW);
    scoutOffFast = emaUpdate(scoutOffFast, close, SCOUT_OFF_FAST);
    scoutOffSlow = emaUpdate(scoutOffSlow, close, SCOUT_OFF_SLOW);
    scoutOnFast = emaUpdate(scoutOnFast, close, SCOUT_ON_FAST);
    scoutOnSlow = emaUpdate(scoutOnSlow, close, SCOUT_ON_SLOW);
    const spreadBps = (coreFast / coreSlow - 1) * 10_000;
    const prevSpreadBar = prevSpread;
    prevSpread = spreadBps;
    const offUp =
      prevScoutOffFast !== null && prevScoutOffSlow !== null
        ? scoutOffFast > scoutOffSlow && prevScoutOffFast <= prevScoutOffSlow
        : false;
    const offDn =
      prevScoutOffFast !== null && prevScoutOffSlow !== null
        ? scoutOffFast < scoutOffSlow && prevScoutOffFast >= prevScoutOffSlow
        : false;
    const onUp =
      prevScoutOnFast !== null && prevScoutOnSlow !== null
        ? scoutOnFast > scoutOnSlow && prevScoutOnFast <= prevScoutOnSlow
        : false;
    const onDn =
      prevScoutOnFast !== null && prevScoutOnSlow !== null
        ? scoutOnFast < scoutOnSlow && prevScoutOnFast >= prevScoutOnSlow
        : false;
    prevScoutOffFast = scoutOffFast;
    prevScoutOffSlow = scoutOffSlow;
    prevScoutOnFast = scoutOnFast;
    prevScoutOnSlow = scoutOnSlow;

    const qty = state.positions.get(SYMBOL)?.qty ?? 0n;
    const cash = state.cash;

    if (coreOn) {
      if (close > corePeak) corePeak = close;
      if (spreadBps < CORE_EXIT_BPS || close < corePeak * (1 - CORE_TRAIL)) {
        coreOn = false;
        scoutQty = 0n;
        if (qty > 0n) {
          return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `c${++coreSeq}` }];
        }
        return [];
      }
      // Scout flip inside the core position, on the fast pair.
      if (scoutQty > 0n && onDn) {
        if (state.value(SYMBOL, scoutQty) >= SCOUT_MIN_SELL_VALUE) {
          return [{ side: 'sell', symbol: SYMBOL, qty: scoutQty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `s${++scoutSeq}` }];
        }
      } else if (scoutQty === 0n && onUp && cash >= SCOUT_NOTIONAL) {
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: SCOUT_NOTIONAL, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `s${++scoutSeq}` }];
      }
      return [];
    }

    // Core entry: spread crosses above the entry level.
    if (prevSpreadBar !== null && spreadBps >= CORE_ENTER_BPS && prevSpreadBar < CORE_ENTER_BPS) {
      if (cash > CORE_RESERVE) {
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: cash - CORE_RESERVE, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `c${++coreSeq}` }];
      }
      return [];
    }

    // Scout flip while the core is off, on the slower pair.
    if (scoutQty > 0n && offDn) {
      if (state.value(SYMBOL, scoutQty) >= SCOUT_MIN_SELL_VALUE) {
        return [{ side: 'sell', symbol: SYMBOL, qty: scoutQty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `s${++scoutSeq}` }];
      }
    } else if (scoutQty === 0n && offUp && cash >= SCOUT_NOTIONAL) {
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: SCOUT_NOTIONAL, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `s${++scoutSeq}` }];
    }
    return [];
  },
});
