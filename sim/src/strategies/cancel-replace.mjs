// Cancel-and-replace optionality: a resting order as a free option during keeper latency.
//
// A limit or stop-entry order rests on the book at a trigger. While the keeper has not yet filled it, the trader
// watches the fast venue; if the market moves against where the order would fill, they cancel (full refund) before
// the keeper acts, and if it moves in their favour they let it fill. The value is the one-sided payoff of the move
// over the keeper's reaction window.
//
// What bounds it (SECURITY.md, PerpEngine): a keeper order fills at a price published AFTER it was created, and a
// cancel is itself a transaction that must beat the keeper's fill; the engine re-validates the trigger at fill and
// leaves a fill that would gap through its own bracket resting. So the "option" is only worth the move during the
// race between the trader's cancel and the keeper's fill, minus the execution fee escrowed per order. This models
// the best case for the trader: they cancel costlessly and instantly whenever the fill would be unfavourable.

import { openLeg, closeLegVoluntary, roundOf } from "../engine.mjs";
import * as venue from "../venue.mjs";

/**
 * @param params.leverage       default the market max
 * @param params.marginUsd      default 1000
 * @param params.everySeconds   default 15 s
 * @param params.holdSeconds    hold after a fill before closing (default the band hold)
 * @param params.cancelLatencyMs how fast the trader can cancel vs the keeper (default 250 ms, i.e. they usually win)
 */
export function cancelReplace(sim, params = {}) {
  const leverage = params.leverage ?? sim.cfg.maxLeverage;
  const marginUsd = params.marginUsd ?? 1000;
  const tps = sim.path.ticksPerSecond;
  const stride = Math.round((params.everySeconds ?? 15) * tps);
  const holdS = params.holdSeconds ?? Math.max(5, sim.levers.minHoldOverrideS ?? 10);
  const cancelTicks = Math.max(1, Math.round(((params.cancelLatencyMs ?? 250) / 1000) * tps));
  const rounds = [];
  const kRng = sim.rng.fork(0x9c);

  for (let t = 0; t + (holdS + 30) * tps < sim.path.n; t += stride) {
    // A marketable limit to go long: it would fill at the next price. The trader holds the option to cancel within
    // `cancelTicks` if the price has moved up (a worse entry for a long). Model the decision: look at the move over
    // the cancel window; if it is unfavourable, cancel (no round, only the opportunity cost of the escrowed fee for
    // the moment it was locked — zero on cancel, fully refunded). If favourable, let it fill and hold.
    const isLong = kRng.uniform() < 0.5;
    const atFill = Math.min(sim.path.n - 1, t + cancelTicks);
    const p0 = sim.path.oracle(t);
    const pCancel = sim.path.oracle(atFill);
    if (!(p0 > 0) || !(pCancel > 0)) continue;
    // Favourable fill for a long = the price did not run up during the window (fill still near or below p0).
    const favourable = isLong ? pCancel <= p0 : pCancel >= p0;
    if (!favourable) {
      // Cancelled: no position, full refund. The only "cost" is the chance the keeper filled first; modelled as a
      // small probability that the cancel lost the race, in which case the trader is filled at the adverse price.
      if (kRng.uniform() > 0.9) {
        const leg = openLeg(sim, { isLong, marginUsd, leverage, atTick: t, rng: kRng });
        if (leg) {
          const s = closeLegVoluntary(sim, leg, leg.openTick + Math.round(holdS * tps), kRng);
          rounds.push(roundOf([leg], [s]));
        }
      }
      continue;
    }
    const leg = openLeg(sim, { isLong, marginUsd, leverage, atTick: t, rng: kRng });
    if (!leg) continue;
    const s = closeLegVoluntary(sim, leg, leg.openTick + Math.round(holdS * tps), kRng);
    rounds.push(roundOf([leg], [s]));
  }
  return rounds;
}
