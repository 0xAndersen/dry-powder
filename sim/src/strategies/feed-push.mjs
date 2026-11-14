// Pushing a thin feed to hunt liquidations / print a profit on an own Turbo position, with the real cost of moving
// the underlying venues.
//
// The oracle is the median of the venues that list a feed (keeper/src/sources.mjs): to move it the attacker must
// walk the order book on enough venues to keep a majority agreeing, and keep the move inside the guards or the feed
// stops publishing:
//   - a feed three venues list needs two of them, so a move must be made on two books (gold: PAXG on Kraken and
//     Coinbase);
//   - a lone venue counts only within 25 bp of the last consensus (the single-venue yen), so one book can move the
//     median at most 25 bp;
//   - venues that disagree by more than 50 bp pause the market (no fills), so the median cannot be pushed past ~50 bp.
// The attacker's only payer is the vault (it is the counterparty), so the gain is their own Turbo position's move,
// capped at 10x margin and taxed by the profit share; moving others into liquidation just pays the vault. The push
// reverts, so the inventory is bought and sold back, paying book impact both ways.
//
// Impact model (Kyle-style, walking a book of USD depth `depthUsd` within a price band): to move the median a
// fraction g costs about depthUsd * g^2 per venue for the round trip (buy up, sell back). `depthUsd` is an estimate
// per feed (flagged in flow.md) and is the lever this strategy is most sensitive to.

import * as venue from "../venue.mjs";

/**
 * @param params.depthUsd     book depth that must be crossed to move the median (estimate; default per feed)
 * @param params.leverage     the attacker's Turbo leverage (default the market max)
 * @param params.marginUsd    margin, bounded so notional <= the $5M position cap (default to the cap)
 * @param params.everySeconds how often an attempt is modelled (default 300 s)
 * @param params.referred     self-referred (default true)
 */
export function feedPush(sim, params = {}) {
  if (sim.cfg.feeMode !== "upside") return []; // the manipulation profits a Turbo position
  const feed = sim.feed;
  const nVenues = feed === "JPY" ? 1 : feed === "XAU" || feed === "EUR" ? 2 : 3;
  const loneCapBps = 25; // a lone venue counts only within 25 bp of consensus
  const pauseBps = 50; // venues over 50 bp apart pause the market
  const gCap = (nVenues === 1 ? loneCapBps : pauseBps) * 1e-4;
  const depthUsd = params.depthUsd ?? defaultDepth(feed);
  const leverage = params.leverage ?? sim.cfg.maxLeverage;
  const positionCapUsd = sim.maxPositionUsd();
  const marginUsd = params.marginUsd ?? positionCapUsd / leverage;
  const sizeUsd = Math.min(marginUsd * leverage, positionCapUsd);
  const referred = params.referred ?? true;
  const tps = sim.path.ticksPerSecond;
  const stride = Math.round((params.everySeconds ?? 300) * tps);
  const rounds = [];
  const share = (sim.levers.profitShareBps ?? venue.termsFor(sim.marketName, sizeUsd, marginUsd).profitShareBps);
  const netShareFactor = 1 - (Number(share) / 1e4) * 0.855; // 0.855 = 0.95 discount x 0.9 referrer share kept back

  for (let t = 0; t + 10 * tps < sim.path.n; t += stride) {
    // The attacker optimises the push size g over a grid up to the guard cap.
    let best = { net: -Infinity, g: 0, gain: 0, cost: 0 };
    for (let g = 0.0005; g <= gCap + 1e-9; g += 0.0005) {
      const profitFrac = Math.min(leverage * g, Number(venue.MAX_PROFIT_MULTIPLE)); // in margins, capped at 10x
      const gain = profitFrac * marginUsd * (referred ? netShareFactor : 1 - Number(share) / 1e4);
      const cost = depthUsd * g * g * nVenues; // round-trip book impact on each venue
      const net = gain - cost;
      if (net > best.net) best = { net, g, gain, cost };
    }
    // The vault pays the manipulated profit (before the attacker's external impact cost).
    const vaultUsd = -best.gain;
    const execFeesUsd = 2 * venue.weiToUsd(venue.EXECUTION_FEE); // open + close keeper orders
    rounds.push({
      notionalUsd: sizeUsd,
      vaultUsd,
      execFeesUsd,
      liqFeesUsd: 0,
      referralUsd: 0,
      dryTokens: 0,
      liquidations: 0,
      attackerCostUsd: best.cost, // external book impact, always paid
      pushBps: best.g * 1e4,
      attackerNetUsd: best.net - execFeesUsd,
    });
  }
  return rounds;
}

/** Estimated USD book depth that must be crossed to move the median by 100% (so depthUsd*g^2 is the round-trip
 *  cost to move it g). Thin feeds have shallow books; these are estimates, swept in the sensitivity analysis. */
function defaultDepth(feed) {
  // Order of magnitude from the liquidity of the venues the oracle reads (PAXG and crypto-exchange FX are thin).
  if (feed === "XAU") return 3_000_000; // PAXG on Kraken + Coinbase: a few $M to move 1%
  if (feed === "JPY") return 1_500_000; // USD/JPY on one crypto venue: thin
  if (feed === "EUR") return 20_000_000;
  return 50_000_000; // BTC/ETH: deep (manipulation hopeless)
}
