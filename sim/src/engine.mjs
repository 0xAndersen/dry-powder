// The simulation driver and the round-trip primitives strategies share. A "round" is one open-to-close (or
// open-to-liquidation) cycle; a strategy yields round records that stats.mjs aggregates and bootstraps. Every money
// flow goes through venue.mjs (which reuses the SDK's settlement), so a round's vault delta is the engine's.

import { makeRng } from "./rng.mjs";
import { buildPath, MARKET_PARAMS } from "./prices.mjs";
import * as venue from "./venue.mjs";
import { fillTick, liquidationFill, holdEndsTick } from "./keeper.mjs";

const SECONDS_PER_YEAR = 365.25 * 86_400;

/** Default levers (the venue as deployed). The sensitivity sweep overrides these. */
export function defaultLevers() {
  return {
    profitShareBps: null, // null: the band's share; a number overrides every position's share
    extraShareBpsQuickClose: 0, // extra profit share on an Upside close inside quickCloseWindowS
    quickCloseSpreadBps: 0, // extra half-spread (bp) charged on an Upside close inside the window
    quickCloseWindowS: 60,
    minHoldOverrideS: null, // null: the band's hold; a number overrides it
    maxLeverage: null, // null: the market's; a number caps new opens
    openTopBand: false, // true opens BTC/ETH Turbo's gated 3000x/5000x bands (raises the market max to its top band)
    maxPositionUsd: null, // null: the market's; a number caps one position's notional
    perAccountDailyMarginUsd: null, // null: none; a number caps margin per account per day
    keeperProfile: "arc",
    keeperLatencyMult: 1,
    guardEnabled: true,
  };
}

/** Builds the price path a sim with these parameters would use. Exposed so a runner can build one path per
 *  (feed, seed) and share it across the many cases on that feed, rather than rebuilding it per case. */
export function buildPathFor(feed, seed, { hours = 48, tickMs = 250, model = "studentt", volMultiplier = 1, fastLeadMs = 150, scenario = null } = {}) {
  return buildPath({ market: feed, seconds: hours * 3600, tickMs, rng: makeRng(seed).fork(0xc0ffee), model, volMultiplier, fastLeadMs, scenario });
}

/** A context handed to each strategy. */
export function makeSim({ marketName, seed, hours = 48, tickMs = 250, model = "studentt", volMultiplier = 1, levers = defaultLevers(), scenario = null, fastLeadMs = 150, rng, prebuiltPath = null }) {
  const cfg = venue.MARKETS[marketName];
  if (!cfg) throw new Error(`unknown market ${marketName}`);
  const params = MARKET_PARAMS[cfg.feed];
  rng = rng ?? makeRng(seed);
  // A prebuilt path must be the one this sim would have built (same feed, seed and run params), so results match.
  const path = prebuiltPath ?? buildPath({ market: cfg.feed, seconds: hours * 3600, tickMs, rng: rng.fork(0xc0ffee), model, volMultiplier, fastLeadMs, scenario });
  const keeperOpts = { profile: levers.keeperProfile, latencyMult: levers.keeperLatencyMult };
  // The guard's ordinary-day reference, in bp/s, for vhat.
  const normalSigma1sBp = ((params.annualVol ?? 0.5) / Math.sqrt(SECONDS_PER_YEAR)) * 1e4;
  return {
    marketName,
    cfg,
    feed: cfg.feed,
    path,
    rng,
    levers,
    hours,
    params,
    keeperDraw: (r = rng) => ({ profile: keeperOpts.profile }),
    /** vhat at a tick: the GARCH conditional 1 s vol over the guard's normal-day reference (keeper/src/guard.mjs). */
    vhat: (tick) => path.sigmaBpAt(tick) / normalSigma1sBp,
    /** The guard caps BTC/ETH Turbo opens at 1000x while vhat > theta (2) (a jump check is folded into vhat here). */
    guardActive(tick) {
      if (!levers.guardEnabled) return false;
      if (marketName !== "BTC-USD-TURBO" && marketName !== "ETH-USD-TURBO") return false;
      return this.vhat(tick) > 2;
    },
    /** The live max leverage at a tick (market cap, lever cap, and the guard). */
    maxLeverageAt(tick) {
      let marketMax = cfg.maxLeverage;
      if (levers.openTopBand && cfg.topBand) marketMax = cfg.topBand; // the owner opened the gated bands
      let lev = marketMax;
      if (this.guardActive(tick) && (marketName === "BTC-USD-TURBO" || marketName === "ETH-USD-TURBO")) {
        lev = Math.min(lev, venue.GUARD_CAP_LEVERAGE);
      }
      if (levers.maxLeverage != null) lev = Math.min(lev, levers.maxLeverage);
      return lev;
    },
    maxPositionUsd() {
      const marketCap = this.cfg.maxPositionSize ?? Infinity;
      return Math.min(marketCap, this.levers.maxPositionUsd ?? Infinity);
    },
  };
}

/**
 * Opens a leg at `atTick`: a keeper order created there, filled one keeper reaction later at the next oracle price
 * (venue fill rules). Returns a leg, or null if the open is invalid (leverage above the live max, under min margin,
 * over the position cap). `rng` lets a strategy keep independent streams per account.
 */
export function openLeg(sim, { isLong, marginUsd, leverage, atTick, referred = false, rng = sim.rng }) {
  const maxLev = sim.maxLeverageAt(atTick);
  const lev = Math.min(leverage, maxLev);
  if (lev < 1) return null;
  const sizeUsd = marginUsd * lev;
  if (marginUsd * 1e6 < Number(venue.MIN_MARGIN)) return null;
  if (sizeUsd > sim.maxPositionUsd()) return null;
  const { tick: fillAt, band } = fillTick(sim.path, atTick, rng, { profile: sim.levers.keeperProfile });
  const price = venue.fillPrice(sim.cfg.feeMode, band, isLong);
  const sizeWei = venue.usdToWei(sizeUsd);
  const marginWei = venue.usdToWei(marginUsd);
  const terms = venue.termsFor(sim.marketName, sizeUsd, marginUsd, {
    profitShareBps: sim.levers.profitShareBps ?? undefined,
    minHold: sim.levers.minHoldOverrideS ?? undefined,
  });
  // Standard open fee (0 for Upside). No skew book is tracked across rounds here, so the surcharge is priced
  // against an empty book (the base fee); strategies that care about skew pass an oi book.
  const openFeeWei = venue.openFeeWei({ feeMode: sim.cfg.feeMode, sizeWei, isLong, marginWei, longOiWei: 0n, shortOiWei: 0n, skewScaleWei: venue.usdToWei(sim.cfg.skewScale) });
  const openFeePaidWei = referred ? openFeeWei - (openFeeWei * venue.REFERRAL_DISCOUNT_BPS) / venue.BPS : openFeeWei;
  return {
    isLong, marginUsd, sizeUsd, leverage: lev,
    entryPrice: price, entryWei: venue.priceToWei(price),
    sizeWei, marginWei, terms, referred,
    openTick: fillAt, openFeePaidWei,
    openFeeUsd: venue.weiToUsd(openFeePaidWei),
    execFeeUsd: venue.weiToUsd(venue.EXECUTION_FEE),
  };
}

/** The 18-decimal mid liquidation price of a leg (its band threshold). */
export function liqPriceWei(leg) {
  return venue.liquidationPriceWei(leg.entryWei, leg.marginWei, leg.sizeWei, leg.isLong, 0n, BigInt(leg.terms.liquidationThresholdBps));
}

/**
 * Closes a leg voluntarily at the first eligible tick at or after `wantTick` (never before its hold ends). Applies
 * the quick-close levers (extra share or spread on an Upside close inside the window). Returns a settlement record,
 * or null if the hold has not ended before the path ends. Funding is negligible over the holds modelled here (the
 * Turbo skew scale is $1bn), so fundingOwed is 0.
 */
export function closeLegVoluntary(sim, leg, wantTick, rng = sim.rng) {
  const holdTick = holdEndsTick(sim.path, leg.openTick, leg.terms.minHold);
  const createdAt = Math.max(wantTick, holdTick);
  if (createdAt >= sim.path.n - 1) return null;
  const { tick: closeAt, band } = fillTick(sim.path, createdAt, rng, { profile: sim.levers.keeperProfile });
  const heldS = (closeAt - leg.openTick) / sim.path.ticksPerSecond;
  let profitShareBps = leg.terms.profitShareBps;
  let band2 = band;
  if (sim.cfg.feeMode === "upside" && heldS < sim.levers.quickCloseWindowS) {
    profitShareBps += sim.levers.extraShareBpsQuickClose;
    const spread = sim.levers.quickCloseSpreadBps * 1e-4;
    if (spread > 0) {
      // A close is a sell for a long (worse = lower) and a buy for a short (worse = higher).
      const mid = band.mid;
      band2 = { mid: leg.isLong ? mid * (1 - spread) : mid * (1 + spread), bid: band.bid, ask: band.ask };
    }
  }
  const exit = venue.fillPrice(sim.cfg.feeMode, band2, leg.isLong);
  const s = venue.closeToVault({
    feeMode: sim.cfg.feeMode, marginWei: leg.marginWei, sizeWei: leg.sizeWei, entryWei: leg.entryWei,
    exitWei: venue.priceToWei(exit), isLong: leg.isLong, profitShareBps, referred: leg.referred, openFeePaidWei: leg.openFeePaidWei,
  });
  return { ...s, closeTick: closeAt, exitPrice: exit, liquidated: false };
}

/**
 * Tries to liquidate a leg from `fromTick`: finds the crossing, the keeper fill, and settles via the liquidation
 * path. Returns a settlement record (liquidated:true) or null if it never crosses within the path.
 */
export function liquidateLeg(sim, leg, fromTick, rng = sim.rng) {
  const fill = liquidationFill(sim.path, Math.max(fromTick, leg.openTick), liqPriceWei(leg), leg.isLong, rng, { profile: sim.levers.keeperProfile });
  if (!fill) return null;
  const s = venue.liquidationToVault(leg.marginWei, leg.sizeWei);
  return { ...s, liquidated: true, crossTick: fill.crossTick, closeTick: fill.fillTick, fillMid: fill.fillMid };
}

/** Builds a round record from one or more leg settlements. */
export function roundOf(legs, settlements, { selfReferral = false } = {}) {
  let vaultUsd = 0, execFeesUsd = 0, liqFeesUsd = 0, referralUsd = 0, notionalUsd = 0, liquidations = 0;
  let dryTokens = 0;
  for (let i = 0; i < legs.length; i += 1) {
    const leg = legs[i];
    const s = settlements[i];
    notionalUsd += leg.sizeUsd;
    execFeesUsd += leg.execFeeUsd + leg.execFeeUsd; // one escrowed at open (order) and one at close
    if (!s) continue;
    vaultUsd += venue.weiToUsd(s.vaultDeltaWei);
    if (s.liquidated) {
      liqFeesUsd += venue.weiToUsd(s.liquidatorFeeWei ?? 0n);
      liquidations += 1;
    } else {
      referralUsd += venue.weiToUsd(s.referralWei ?? 0n);
    }
  }
  return { notionalUsd, vaultUsd, execFeesUsd, liqFeesUsd, referralUsd, dryTokens, liquidations };
}

/** Runs one strategy over a fresh sim and returns its rounds plus the sim (for diagnostics). */
export function runStrategy(strategyFn, opts) {
  const sim = makeSim(opts);
  const rounds = strategyFn(sim, opts.params ?? {});
  return { rounds, sim };
}
