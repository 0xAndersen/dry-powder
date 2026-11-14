// Self-hedged pairs across two accounts, harvesting the overshoot past a liquidation (SECURITY.md "Turbo markets",
// "The farm, priced"). A long on account A and a short on account B open at the same Turbo mid, self-referred to a
// third account. The price runs; one leg hits its liquidation threshold and is liquidated at the first keeper price
// past it (the overshoot); the other leg is closed on the same move once its hold is over. The liquidated leg loses
// its margin less the 2% liquidator fee the farmer takes back as its own keeper; the winning leg keeps the move, less
// the band's profit share after the referral discount and share.
//
// Per pair, in margins of one leg, the house keeps  0.98 - (1 - 0.855 s) * min(lambda * move, 10)  (SECURITY.md).
// This strategy does not impose that formula; it settles both legs through the venue (which reuses the SDK), so the
// realised house edge per pair is an output to compare with the table.

import { openLeg, closeLegVoluntary, liquidateLeg, liqPriceWei, roundOf } from "../engine.mjs";
import * as venue from "../venue.mjs";

/**
 * @param params.leverage       the leverage each leg opens at (the band is resolved from it)
 * @param params.marginUsd      margin per leg (default 1000)
 * @param params.everySeconds   how often a new pair is opened (default 60 s of sim time)
 * @param params.maxHoldSeconds give up and close both if neither leg has liquidated by now (default 1 h)
 */
export function hedgedPairs(sim, params = {}) {
  const leverage = params.leverage ?? 2000;
  const marginUsd = params.marginUsd ?? 1000;
  const stride = Math.round((params.everySeconds ?? 60) * sim.path.ticksPerSecond);
  const maxHold = Math.round((params.maxHoldSeconds ?? 3600) * sim.path.ticksPerSecond);
  const rounds = [];
  const aRng = sim.rng.fork(0xa);
  const bRng = sim.rng.fork(0xb);
  const kRng = sim.rng.fork(0xc);

  for (let t = 0; t + maxHold < sim.path.n; t += stride) {
    const long = openLeg(sim, { isLong: true, marginUsd, leverage, atTick: t, referred: true, rng: aRng });
    const short = openLeg(sim, { isLong: false, marginUsd, leverage, atTick: t, referred: true, rng: bRng });
    if (!long || !short) continue;
    // The first leg to cross its liquidation threshold, from the later of the two fills.
    const from = Math.max(long.openTick, short.openTick);
    const longLiq = liqPriceWei(long);
    const shortLiq = liqPriceWei(short);
    const lL = Number(longLiq) / 1e18;
    const sL = Number(shortLiq) / 1e18;
    let crossTick = -1;
    let loser = null;
    const end = Math.min(sim.path.n - 1, from + maxHold);
    for (let i = from; i <= end; i += 1) {
      const mid = sim.path.oracle(i);
      if (longLiq !== null && (longLiq === 0n ? false : mid <= lL)) { crossTick = i; loser = long; break; }
      if (shortLiq !== null && (shortLiq === 0n ? false : mid >= sL)) { crossTick = i; loser = short; break; }
    }
    let legs, settlements;
    if (loser) {
      const winner = loser === long ? short : long;
      const ls = liquidateLeg(sim, loser, crossTick, kRng);
      // The winner is closed on the same move, once its hold is over (liquidation never waits; the close does).
      const ws = closeLegVoluntary(sim, winner, Math.max(crossTick, winner.openTick), kRng);
      legs = [loser, winner];
      settlements = [ls, ws];
    } else {
      // Neither liquidated within the window: close both at the max hold (a rare, benign outcome for the farm).
      const ls = closeLegVoluntary(sim, long, end, kRng);
      const ss = closeLegVoluntary(sim, short, end, kRng);
      legs = [long, short];
      settlements = [ls, ss];
    }
    const round = roundOf(legs, settlements, { selfReferral: true });
    // House edge per pair in margins of one leg, for the SECURITY.md comparison.
    round.housePerPairMargins = round.vaultUsd / marginUsd;
    round.dryTokens = dryFromSettlements(settlements);
    rounds.push(round);
  }
  return rounds;
}

/** DRY (whole tokens) minted on the losing leg's net loss, at the start of the decay curve (new accounts). */
function dryFromSettlements(settlements) {
  let dry = 0;
  for (const s of settlements) {
    if (s && s.rebateSignedWei < 0n) dry += Number(venue.dryMinted(-s.rebateSignedWei, 0n)) / 1e18;
  }
  return dry;
}
