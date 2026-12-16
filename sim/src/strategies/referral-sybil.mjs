// Self-referral and Sybil farming of referral fees and DRY rebates.
//
// Referral (SECURITY.md "Referrals", "Open"): a trader refers themselves from a second address, taking the 5%
// discount and the 10% referrer share — about 14.5% of their own fees back. On Turbo that is 14.5% of the profit
// share they pay on wins; on Standard, of the notional fees. It is a fee cut anyone can claim, already reflected in
// the vault's balance (the house keeps less), so on its own it cannot make losing trades profitable.
//
// DRY (SECURITY.md "DRY on net results"): the rebate pays on NET losses only, capped at 1% of notional, minted only
// at a new low in the account's running result, at a rate that halves past $1M of rebated loss. A Sybil that just
// loses, to mint DRY, pays those losses to the vault. This strategy runs a book of unhedged directional Turbo
// trades across many throwaway accounts (each a fresh rebate ledger, so every loss is a "new low") and reports the
// referral captured and the DRY minted per $1M against the vault's PnL — the honest measure of whether farming the
// incentives, without the hedged-pair overshoot, is positive-EV. (The free version is hedged-pairs + DRY.)

import { openLeg, closeLegVoluntary, liquidateLeg, liqPriceWei, roundOf } from "../engine.mjs";
import * as venue from "../venue.mjs";

/**
 * @param params.leverage      default 1000
 * @param params.marginUsd     default 1000
 * @param params.everySeconds  default 20 s
 * @param params.maxHoldSeconds default 120 s
 * @param params.dryValuePerUsd staker-yield value of 1 DRY in USD (default 0; swept in sensitivity)
 */
export function referralSybil(sim, params = {}) {
  const leverage = params.leverage ?? 1000;
  const marginUsd = params.marginUsd ?? 1000;
  const tps = sim.path.ticksPerSecond;
  const stride = Math.round((params.everySeconds ?? 20) * tps);
  const maxHold = Math.round((params.maxHoldSeconds ?? 120) * tps);
  const rounds = [];
  const dRng = sim.rng.fork(0x5b);

  for (let t = 0; t + maxHold < sim.path.n; t += stride) {
    const isLong = dRng.uniform() < 0.5;
    const leg = openLeg(sim, { isLong, marginUsd, leverage, atTick: t, referred: true, rng: dRng });
    if (!leg) continue;
    const liq = liqPriceWei(leg);
    const liqF = liq === null ? null : Number(liq) / 1e18;
    const holdEnd = leg.openTick + Math.round(leg.terms.minHold * tps);
    // Close at the end of the hold (a scalper churning fees and DRY), unless liquidated first.
    let settlement = null;
    const end = Math.min(sim.path.n - 1, t + maxHold);
    for (let i = leg.openTick; i <= end; i += 1) {
      const mid = sim.path.oracle(i);
      if (liqF !== null && (isLong ? mid <= liqF : mid >= liqF)) { settlement = liquidateLeg(sim, leg, i, dRng); break; }
      if (i >= holdEnd) { settlement = closeLegVoluntary(sim, leg, i, dRng); break; }
    }
    if (!settlement) settlement = closeLegVoluntary(sim, leg, end, dRng);
    const round = roundOf([leg], [settlement], { selfReferral: true });
    // Each account is fresh, so any net loss is a new low: DRY minted on the loss (capped at 1% notional in venue).
    round.dryTokens = settlement.rebateSignedWei < 0n ? Number(venue.dryMinted(-settlement.rebateSignedWei, 0n)) / 1e18 : 0;
    rounds.push(round);
  }
  return rounds;
}
