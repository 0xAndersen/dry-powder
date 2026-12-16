// Momentum scalping at high leverage (1000x, 2000x, 5000x). The bot reads a short lookback of the oracle, opens a
// Turbo position in the direction of the recent move at the chosen leverage, brackets it with a take-profit and a
// stop, waits out the minimum hold, and closes at whichever comes first (or at a max hold). It is the honest
// directional trader at extreme leverage: the question is whether riding momentum beats a vault that fills keeper
// orders at the next price (no stale-price edge), caps profit at 10x and taxes wins with the profit share.

import { openLeg, closeLegVoluntary, liquidateLeg, liqPriceWei, roundOf } from "../engine.mjs";

/**
 * @param params.leverage        1000 | 2000 | 5000 (capped at the market's live max and the guard)
 * @param params.marginUsd       margin per trade (default 1000)
 * @param params.lookbackSeconds momentum window (default 20 s)
 * @param params.takeProfitR     take-profit at this multiple of margin (default 3)
 * @param params.stopR           stop-loss at this fraction of margin (default 0.5)
 * @param params.everySeconds    how often a new trade is opened (default 30 s)
 * @param params.maxHoldSeconds  force the exit by now (default 300 s)
 */
export function momentum(sim, params = {}) {
  const leverage = params.leverage ?? 2000;
  const marginUsd = params.marginUsd ?? 1000;
  const lookback = Math.round((params.lookbackSeconds ?? 20) * sim.path.ticksPerSecond);
  const tpR = params.takeProfitR ?? 3;
  const stopR = params.stopR ?? 0.5;
  const stride = Math.round((params.everySeconds ?? 30) * sim.path.ticksPerSecond);
  const maxHold = Math.round((params.maxHoldSeconds ?? 300) * sim.path.ticksPerSecond);
  const rounds = [];
  const kRng = sim.rng.fork(0x3a);

  for (let t = lookback; t + maxHold < sim.path.n; t += stride) {
    const now = sim.path.oracle(t);
    const past = sim.path.oracle(t - lookback);
    if (!(now > 0) || !(past > 0) || now === past) continue;
    const isLong = now > past; // ride the move
    const leg = openLeg(sim, { isLong, marginUsd, leverage, atTick: t, rng: kRng });
    if (!leg) continue;
    const entry = leg.entryPrice;
    // Price targets: take-profit at +tpR margins, stop at -stopR margins (in price terms via the leverage).
    const tpMove = (tpR / leg.leverage) * (isLong ? 1 : -1);
    const stopMove = (stopR / leg.leverage) * (isLong ? -1 : 1);
    const tpPrice = entry * (1 + tpMove);
    const stopPrice = entry * (1 + stopMove);
    const liq = liqPriceWei(leg);
    const liqF = liq === null ? null : Number(liq) / 1e18;

    // Walk forward: first of take-profit, stop, liquidation, or max hold.
    const end = Math.min(sim.path.n - 1, t + maxHold);
    const holdEnd = leg.openTick + Math.round(leg.terms.minHold * sim.path.ticksPerSecond);
    let settlement = null, legs = [leg];
    for (let i = leg.openTick; i <= end; i += 1) {
      const mid = sim.path.oracle(i);
      // Liquidation never waits for the hold.
      if (liqF !== null && (isLong ? mid <= liqF : mid >= liqF)) {
        settlement = liquidateLeg(sim, leg, i, kRng);
        break;
      }
      if (i < holdEnd) continue; // take-profit / stop wait out the hold
      const hitTp = isLong ? mid >= tpPrice : mid <= tpPrice;
      const hitStop = isLong ? mid <= stopPrice : mid >= stopPrice;
      if (hitTp || hitStop) {
        settlement = closeLegVoluntary(sim, leg, i, kRng);
        break;
      }
    }
    if (!settlement) settlement = closeLegVoluntary(sim, leg, end, kRng);
    rounds.push(roundOf(legs, [settlement]));
  }
  return rounds;
}
