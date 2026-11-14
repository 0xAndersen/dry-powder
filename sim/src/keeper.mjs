// The keeper's timing, calibrated from sim/src/calibration.json (status/keeper.json plus the documented Arc
// projection). The keeper reacts to each quote: on a crossing (a liquidation price or an order trigger) or a
// marketable order it signs the live median price and sends it, with a crossing-to-execution delay drawn from a
// lognormal (p50 ~0.35 s, p95 ~0.75 s on Arc) and a rare heavy tail for the public-RPC stalls the testnet keeper
// shows. The price that fills is the efficient price at (event time + reaction), plus the oracle's own second
// resolution (the worst case is the turn of the next whole second, since the oracle takes one price per feed per
// second). All faithful to keeper/src/operator.mjs (stampTime, runUrgent, due).

import calibration from "./calibration.json" with { type: "json" };

/** Draws one crossing-to-execution reaction delay in milliseconds. `profile` is "arc" (default) or "local". */
export function drawReactionMs(rng, { profile = "arc", stall = true } = {}) {
  const cal = calibration.keeperLatencyMs;
  if (profile === "local") {
    const p = cal.local;
    const mu = Math.log(p.p50);
    const sigma = (Math.log(p.p95) - mu) / 1.645;
    return Math.exp(mu + sigma * rng.normal());
  }
  const p = cal.arc;
  let ms = Math.exp(Math.log(p.median) + p.sigmaLog * rng.normal());
  if (stall && rng.uniform() < cal.stall.probPerReaction) ms += cal.stall.ms * (0.5 + rng.uniform());
  return ms;
}

/** Ticks a reaction delay spans on a path of this resolution. */
export function reactionTicks(path, ms) {
  return Math.max(1, Math.round((ms / 1000) * path.ticksPerSecond));
}

/**
 * The oracle price that fills a keeper order created at tick `createdTick`, and the tick it fills at. The keeper
 * reacts within `reactionMs`; the fill is the oracle band one reaction later (a marketable order: the next price
 * after it, as PerpEngine.executeOrder requires publishTime >= createdAt). Returns { tick, band }.
 */
export function fillTick(path, createdTick, rng, opts = {}) {
  const dt = reactionTicks(path, drawReactionMs(rng, opts));
  const tick = Math.min(path.n - 1, createdTick + dt);
  return { tick, band: path.oracleBand(tick) };
}

/**
 * Finds where a position is liquidated and the price the keeper fills the liquidation at. Walks the oracle mid from
 * `fromTick` until the mid crosses the position's liquidation price, then the keeper reacts after `reactionMs`; the
 * fill price is the oracle band at (crossing + reaction). Returns null if it never crosses within `maxTicks`.
 *
 * `liqPriceWei` is the 18-decimal liquidation price (null = never liquidatable, 0n = always). `isLong`: a long is
 * liquidated at or below it, a short at or above.
 */
export function liquidationFill(path, fromTick, liqPriceWei, isLong, rng, { maxTicks = path.n, ...opts } = {}) {
  if (liqPriceWei === null) return null;
  const liq = Number(liqPriceWei) / 1e18;
  const end = Math.min(path.n - 1, fromTick + maxTicks);
  for (let i = fromTick; i <= end; i += 1) {
    const mid = path.oracle(i);
    const crossed = liqPriceWei === 0n ? !isLong : isLong ? mid <= liq : mid >= liq;
    if (crossed) {
      const dt = reactionTicks(path, drawReactionMs(rng, opts));
      const fillAt = Math.min(path.n - 1, i + dt);
      return { crossTick: i, fillTick: fillAt, band: path.oracleBand(fillAt), crossMid: mid, fillMid: path.oracle(fillAt) };
    }
  }
  return null;
}

/** Whole-second chain time of a tick (block timestamps have 1 s resolution: operator.mjs clock()). */
export const tickToSecond = (path, tick) => Math.floor((tick / path.ticksPerSecond));

/** The earliest tick a voluntary close may execute: openTick plus the minimum hold in seconds (PerpEngineBase
 *  ._exitPrice counts the hold in whole seconds of block time). Liquidation never waits. */
export function holdEndsTick(path, openTick, minHoldSeconds) {
  return openTick + Math.round(minHoldSeconds * path.ticksPerSecond);
}
