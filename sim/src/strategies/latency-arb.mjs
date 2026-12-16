// Latency arbitrage: a bot that sees a fast venue `fastLeadMs` ahead of the oracle and trades against it.
//
// Two paths, matching the engine's two execution routes:
//   - "direct" (Standard markets, <=100x): a direct open reads the stored on-chain price, which can be up to
//     maxPriceAge (10 s on testnet) old and only refreshes on a 10 bp move or every 60 s. A bot that sees the real
//     price gap away from the stale stored price before the keeper pushes can open at the stale price and close
//     once it catches up. This is the open surface SECURITY.md prices at ~+$27k/month for 5% of accounts.
//   - "order" (Turbo, and anything >100x): keeper orders fill at a price published AFTER the order
//     (PerpEngine.executeOrder / PriceBeforeOrder), so seeing the fast venue ahead buys nothing: the fill is the
//     next real price, not the stale one. The capture should be ~0 minus frictions.

import { openLeg, closeLegVoluntary, roundOf } from "../engine.mjs";
import * as venue from "../venue.mjs";

/**
 * @param params.mode           "direct" | "order"
 * @param params.leverage       default 100 (direct) or the market max (order)
 * @param params.marginUsd      default 1000
 * @param params.pushMoveBps    reader push threshold, bp (default 10, the v3.3 default)
 * @param params.heartbeatS     reader heartbeat, s (default 60)
 * @param params.maxPriceAgeS   staleness limit for a direct trade (default 10, testnet)
 * @param params.gapBufferBps   require the gap to beat the round-trip cost by this much (default 1)
 */
export function latencyArb(sim, params = {}) {
  const mode = params.mode ?? (sim.cfg.feeMode === "upside" ? "order" : "direct");
  const marginUsd = params.marginUsd ?? 1000;
  const tps = sim.path.ticksPerSecond;
  const rounds = [];
  const kRng = sim.rng.fork(0x1a);

  if (mode === "order") {
    // The keeper-order path. The bot places a market order when the fast venue shows a move; it fills at the next
    // price. Capture the realised PnL from entry (next price) to a close one lookahead later.
    const leverage = params.leverage ?? sim.cfg.maxLeverage;
    const holdS = Math.max(5, sim.levers.minHoldOverrideS ?? 10);
    const stride = Math.round((params.everySeconds ?? 15) * tps);
    const lead = sim.path.leadTicks;
    for (let t = lead; t + (holdS + 5) * tps < sim.path.n; t += stride) {
      const seen = sim.path.fast(t); // efficient price `lead` ahead: the bot's information
      const oracleNow = sim.path.oracle(t);
      if (!(seen > 0) || !(oracleNow > 0)) continue;
      const isLong = seen > oracleNow; // trade toward where the oracle is heading
      const leg = openLeg(sim, { isLong, marginUsd, leverage, atTick: t, rng: kRng });
      if (!leg) continue;
      const s = closeLegVoluntary(sim, leg, leg.openTick + Math.round(holdS * tps), kRng);
      rounds.push(roundOf([leg], [s]));
    }
    return rounds;
  }

  // The direct stale-price path. Simulate the reader's stored price, then act on the gap.
  const leverage = Math.min(params.leverage ?? 100, 100, sim.cfg.maxLeverage);
  const pushMove = (params.pushMoveBps ?? 10) * 1e-4;
  const heartbeat = Math.round((params.heartbeatS ?? 60) * tps);
  const maxAge = Math.round((params.maxPriceAgeS ?? 10) * tps);
  const gapBuffer = (params.gapBufferBps ?? 1) * 1e-4;
  // Round-trip cost at this leverage: open+close base fee (bp of notional) capped at 10% of margin per side,
  // plus the confidence spread crossed twice.
  const feeFrac = Math.min(2 * Number(venue.BASE_FEE_BPS) * 1e-4, 2 * Number(venue.MARGIN_FEE_CAP_BPS) * 1e-4 / leverage * leverage); // = min(10bp, 20% ) -> 10bp dominates below 200x
  const spreadFrac = 2 * (sim.params.venueNoiseBp * 1e-4);
  const cost = feeFrac + spreadFrac;

  let stored = sim.path.oracle(0);
  let storedAt = 0;
  let coolUntil = 0;
  for (let t = 1; t + 2 * maxAge < sim.path.n; t += 1) {
    const oracle = sim.path.oracle(t);
    // Reader push: on a move past the threshold or the heartbeat.
    if (Math.abs(oracle / stored - 1) >= pushMove || t - storedAt >= heartbeat) {
      stored = oracle;
      storedAt = t;
    }
    if (t < coolUntil) continue;
    const age = t - storedAt;
    if (age > maxAge) continue; // a direct trade reverts OraclePriceStale
    const seen = sim.path.fast(t); // what the bot knows the price really is (lead ahead)
    const gap = (seen - stored) / stored;
    if (Math.abs(gap) < cost + gapBuffer) continue;
    const isLong = gap > 0; // the stored price is below the real price: buy it cheap
    // Open direct at the stale stored band; close when the oracle has caught up (the next push), at a fresh price.
    const band = { mid: stored, bid: stored * (1 - sim.params.venueNoiseBp * 1e-4), ask: stored * (1 + sim.params.venueNoiseBp * 1e-4) };
    const entry = venue.fillPrice("standard", band, isLong);
    const sizeUsd = marginUsd * leverage;
    const entryWei = venue.priceToWei(entry);
    const sizeWei = venue.usdToWei(sizeUsd);
    const marginWei = venue.usdToWei(marginUsd);
    const openFeeWei = venue.openFeeWei({ feeMode: "standard", sizeWei, isLong, marginWei, longOiWei: 0n, shortOiWei: 0n, skewScaleWei: venue.usdToWei(sim.cfg.skewScale) });
    // Close at a fresh oracle once it has converged (one maxPriceAge later, or when the next push lands).
    const closeTick = Math.min(sim.path.n - 1, t + maxAge);
    const exitBand = sim.path.oracleBand(closeTick);
    const exit = venue.fillPrice("standard", exitBand, isLong); // close sells at bid / buys at ask (adverse)
    const s = venue.closeToVault({ feeMode: "standard", marginWei, sizeWei, entryWei, exitWei: venue.priceToWei(exit), isLong, openFeePaidWei: openFeeWei });
    const leg = { sizeUsd, execFeeUsd: 0, isLong };
    rounds.push(roundOf([leg], [s]));
    // One position per market per trader at a time; wait for the stored price to refresh before the next.
    coolUntil = t + maxAge;
  }
  return rounds;
}
