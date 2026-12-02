// Drift Rider — cbBTC scalp-race bot for make.fun's btc-race-4h-20261201-1000.
//
// The dev window (24h of 1-minute bars, Dec 1-2) trends up: buy-and-hold
// gains about +290 bps with only a 3.3% max drawdown, while 5-bar dips of
// 30 bps or more bounce on average ~23 bps within 16 bars. So the bot
// rides the drift with a large core long and scalps the noise with a
// small swing slice:
//
//   * Core: $850 bought once on the first tradable bar, held to the end.
//     It captures the drift and does the heavy lifting on PnL.
//   * Swing: $150 that mean-reverts. It buys when the close has fallen
//     30 bps or more under the close 5 bars ago, and sells on a +20 bps
//     bounce over its fill, a -35 bps stop under its fill, a 16-bar
//     timeout, or a +25 bps 5-bar spike (the move is spent). After a
//     stop-loss exit it waits 30 bars before buying another dip on
//     signal, so one slide cannot trigger a chain of losing re-entries.
//   * Pace: the race needs >= 20 filled trades in 240 bars, so the bot
//     targets 22 filled trades by bar 238. When it falls behind that
//     pace it forces a swing flip, waiting for a flat-or-favourable
//     1-minute tick unless the window is nearly over (bar 220+), when it
//     forces unconditionally. Past bar 240 the pace turns off: a longer
//     window is the dev window, which needs only a positive PnL.
//
// A full-size round trip costs ~26 bps in fee, slippage and pool impact,
// a $150 swing round trip ~15 bps, so the swing only fires on sharp
// moves where the dev window showed a real bounce. Long only, one
// position, deterministic: every decision is a pure function of the bars
// and fills, in bigint arithmetic. No clock, no randomness, no network,
// no files.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// Sizing: $850 core held to the end, $150 swing slice that does the
// trading. A trade must be worth at least $100 to count and to clear
// the race's minimum notional.
const CORE_USDC = 850_000_000n;
const SWING_USDC = 150_000_000n;
const MIN_TRADE_USDC = 100_000_000n;

// Signals, in basis points over a 5-bar lookback.
const LOOKBACK_BARS = 5;
const DIP_BPS = 30n; // buy the swing when 5-bar return <= -30 bps
const SPIKE_BPS = 25n; // sell the swing when 5-bar return >= +25 bps
const BOUNCE_BPS = 20n; // sell the swing +20 bps over its fill
const STOP_BPS = 35n; // sell the swing -35 bps under its fill
const HOLD_LIMIT_BARS = 16; // sell the swing after 16 bars held
const MAX_SLIPPAGE_BPS = 300; // 1-minute moves are tens of bps at most

// Pace: 22 filled trades by bar 238 (the last batch whose orders can
// still fill, at bar 239's open). Only while the tradable index is
// under 240 — past that the window is the dev window, not the race.
const PACE_TARGET_TRADES = 22n;
const PACE_TARGET_BARS = 239n;
const PACE_CUTOFF_BAR = 240;
const PACE_FORCE_BAR = 220; // past here, force a flip on any tick

// Price history, newest last. Everything below is derived from it,
// the fills the harness reports, and the account state.
const closes: bigint[] = [];
let fills = 0; // filled orders (core buy counts as one)
let coreBought = false;
let swingHeld = false;
let swingFillPrice: bigint | null = null;
let swingFillQty = 0n;
let swingHeldSince = -1; // tradable index when the swing was filled
let nextOrder = 0;
// After a stop-loss exit, the market that just stopped us out is
// usually still falling; wait this many bars before buying another dip
// on signal, so one slide cannot trigger a chain of losing re-entries.
// Forced (pace) buys are exempt, so the trade count stays protected.
const STOP_COOLDOWN_BARS = 30;
let dipCooldownUntil = -1;

function retBps(now: bigint, then: bigint): bigint {
  return ((now - then) * 10000n) / then;
}

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    // First, learn what filled on this bar's open.
    for (const fill of batch.fills) {
      if (fill.symbol !== SYMBOL || fill.status !== 'filled') continue;
      if (fill.client_id.startsWith('_')) continue;
      fills++;
      if (fill.client_id.startsWith('core')) {
        coreBought = true;
      } else if (fill.side === 'buy') {
        swingHeld = true;
        swingFillPrice = BigInt(fill.price);
        swingFillQty = BigInt(fill.qty);
        swingHeldSince = state.seq - state.warmupBars;
      } else {
        swingHeld = false;
        swingFillPrice = null;
        swingFillQty = 0n;
        swingHeldSince = -1;
      }
    }

    const bar = state.latest.get(SYMBOL);
    if (bar === undefined) return [];
    const close = BigInt(bar.c);
    closes.push(close);

    // Warm-up batches build history but never trade.
    if (state.warmingUp) return [];

    const ti = state.seq - state.warmupBars;

    // Core: buy once, at the first tradable batch, and hold it.
    if (!coreBought) {
      nextOrder++;
      return [
        {
          side: 'buy',
          symbol: SYMBOL,
          notional_quote_units: CORE_USDC,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: `core${nextOrder}`,
        },
      ];
    }

    // Are we behind the trade pace the race needs?
    const behindPace =
      ti < PACE_CUTOFF_BAR &&
      BigInt(fills) * PACE_TARGET_BARS < BigInt(ti + 1) * PACE_TARGET_TRADES;

    // Last 1-minute return, in bps, and the 5-bar return when we have
    // a full lookback.
    let tickBps = 0n;
    if (closes.length >= 2) {
      tickBps = retBps(close, closes[closes.length - 2]);
    }
    let fiveBarBps: bigint | null = null;
    if (closes.length > LOOKBACK_BARS) {
      fiveBarBps = retBps(close, closes[closes.length - 1 - LOOKBACK_BARS]);
    }

    if (!swingHeld) {
      // Flat in the swing slice: buy the dip, or a forced buy when
      // behind pace. A forced buy waits for a flat-or-down tick unless
      // the window is nearly over. A signal dip buy respects the
      // stop-loss cooldown; a forced buy does not.
      const dip =
        fiveBarBps !== null &&
        fiveBarBps <= -DIP_BPS &&
        ti >= dipCooldownUntil;
      const force = behindPace && (ti >= PACE_FORCE_BAR || tickBps <= 0n);
      if (dip || force) {
        const spend = state.cash < SWING_USDC ? state.cash : SWING_USDC;
        if (spend >= MIN_TRADE_USDC) {
          nextOrder++;
          return [
            {
              side: 'buy',
              symbol: SYMBOL,
              notional_quote_units: spend,
              max_slippage_bps: MAX_SLIPPAGE_BPS,
              client_id: `s${nextOrder}`,
            },
          ];
        }
      }
      return [];
    }

    // Holding the swing: sell the bounce, the stop, the timeout, a
    // spent spike, or a forced sell when behind pace (same tick rule,
    // other direction). A stop-loss exit starts the re-entry cooldown.
    let exit = false;
    let stoppedOut = false;
    if (swingFillPrice !== null) {
      if (close * 10000n >= swingFillPrice * (10000n + BOUNCE_BPS)) exit = true;
      if (close * 10000n <= swingFillPrice * (10000n - STOP_BPS)) {
        exit = true;
        stoppedOut = true;
      }
    }
    if (swingHeldSince >= 0 && ti - swingHeldSince >= HOLD_LIMIT_BARS) exit = true;
    if (fiveBarBps !== null && fiveBarBps >= SPIKE_BPS) exit = true;
    if (behindPace && (ti >= PACE_FORCE_BAR || tickBps >= 0n)) exit = true;
    if (!exit) return [];
    if (stoppedOut) dipCooldownUntil = ti + STOP_COOLDOWN_BARS;

    // Sell the swing slice. If its value slipped under the $100
    // minimum, top the quantity up from the core so the sell clears it.
    let qty = swingFillQty;
    if (state.value(SYMBOL, qty) < MIN_TRADE_USDC) {
      const held = state.positions.get(SYMBOL)?.qty ?? 0n;
      const needed = (MIN_TRADE_USDC * 10_000_000n) / close;
      qty = needed > held ? held : needed;
      if (qty < swingFillQty) qty = swingFillQty;
    }
    if (qty <= 0n) return [];
    nextOrder++;
    return [
      {
        side: 'sell',
        symbol: SYMBOL,
        qty,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
        client_id: `s${nextOrder}`,
      },
    ];
  },
});
