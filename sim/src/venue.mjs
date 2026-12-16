// The venue model: every fee, fill, cap, hold, band and settlement rule the engine enforces, reused from the SDK's
// pure functions where they exist (sdk/src/risk.ts: settle, pricePnl, liquidationPrice, positionTerms, feeCap,
// rebateFor, assessRisk) and mirrored from the contract where they are not (the skew-surcharge open fee is
// PerpEngineBase._openFee; the vault-balance bookkeeping is _settle / _tryLiquidate / _collectFee).
//
// Hot-path amounts are floats (USDC dollars, raw prices); at every settlement boundary they are converted to the
// engine's fixed point (USDC 6 decimals, price 18 decimals) and run through the SDK's exact bigint functions, so
// the money the sim moves is the money the contract would move. sim/test/venue.test.mjs pins this against
// hand-computed contract cases and against the SDK across random inputs.

import {
  settle as sdkSettle,
  pricePnl as sdkPricePnl,
  liquidationPrice as sdkLiquidationPrice,
  positionTerms as sdkPositionTerms,
  feeCap as sdkFeeCap,
  rebateFor as sdkRebateFor,
} from "../../sdk/src/risk.ts";

// ── Engine constants (PerpEngineBase, Deploy.s.sol) ──
export const BPS = 10_000n;
export const BASE_FEE_BPS = 5n; // baseFeeBps
export const MAX_SKEW_FEE_BPS = 10n; // maxSkewFeeBps
export const MARGIN_FEE_CAP_BPS = 1_000n; // 10% of margin per side
export const DEFAULT_PROFIT_SHARE_BPS = 2_000n;
export const REFERRAL_SHARE_BPS = 1_000n; // referrer earns 10% of the fee
export const REFERRAL_DISCOUNT_BPS = 500n; // referred trader pays 5% less
export const LIQUIDATOR_FEE_BPS = 200n; // 2% of margin to the liquidator
export const MAX_PROFIT_MULTIPLE = 10n;
export const MIN_MARGIN = 5_000_000n; // 5 USDC
export const EXECUTION_FEE = 100_000n; // 0.10 USDC per keeper order
export const DIRECT_MAX_LEVERAGE = 100;
export const REBATE_NOTIONAL_BPS = 100n;
export const TURBO_MAX_POSITION = 5_000_000_000_000n; // $5M notional, 6 decimals
export const GUARD_CAP_LEVERAGE = 1000; // the volatility guard caps BTC/ETH Turbo opens at 1000x

// ── Fixed-point helpers ──
export const usdToWei = (x) => BigInt(Math.round(x * 1e6)); // USDC, 6 decimals
/** Price to 18 decimals via 8-decimal feed resolution (what the oracle publishes), so no float precision is lost. */
export const priceToWei = (p) => BigInt(Math.round(p * 1e8)) * 10n ** 10n;
export const weiToUsd = (x) => Number(x) / 1e6;

const band = (maxLeverage, liq, share, hold) => ({ maxLeverage, liquidationThresholdBps: liq, profitShareBps: share, minHold: hold });

/** The BTC / ETH Turbo bands (Deploy.s.sol turboBands). 3000x and 5000x are listed but closed at launch. */
export const TURBO_BANDS_BTC = [band(1000, 9000, 2000, 5), band(2000, 9000, 2600, 10), band(3000, 8000, 2600, 10), band(5000, 8000, 4200, 10)];
export const TURBO_BANDS_ETH = [band(1000, 9000, 2000, 5), band(2000, 9000, 2900, 10), band(3000, 8000, 3100, 10), band(5000, 8000, 4800, 10)];
const oneBand = (maxLev) => [band(maxLev, 9000, 2000, 0)];

/** The twelve launch markets (Deploy._listMarkets). `openLeverage` is the market maximum as deployed (BTC/ETH
 *  Turbo open at 2000x; their 3000x/5000x bands are listed but gated). */
export const MARKETS = {
  "BTC-USD": { feed: "BTC", feeMode: "standard", maxLeverage: 1000, maxOiPerSide: 1_000_000, skewScale: 250_000 },
  "ETH-USD": { feed: "ETH", feeMode: "standard", maxLeverage: 1000, maxOiPerSide: 1_000_000, skewScale: 250_000 },
  "SOL-USD": { feed: "SOL", feeMode: "standard", maxLeverage: 500, maxOiPerSide: 1_000_000, skewScale: 250_000 },
  "EUR-USD": { feed: "EUR", feeMode: "standard", maxLeverage: 500, maxOiPerSide: 1_000_000, skewScale: 250_000 },
  "JPY-USD": { feed: "JPY", feeMode: "standard", maxLeverage: 100, maxOiPerSide: 1_000_000, skewScale: 250_000, invert: true },
  "XAU-USD": { feed: "XAU", feeMode: "standard", maxLeverage: 500, maxOiPerSide: 1_000_000, skewScale: 250_000 },
  "BTC-USD-TURBO": { feed: "BTC", feeMode: "upside", maxLeverage: 2000, topBand: 5000, bands: TURBO_BANDS_BTC, maxOiPerSide: 1_000_000_000, skewScale: 1_000_000_000, maxPositionSize: 5_000_000 },
  "ETH-USD-TURBO": { feed: "ETH", feeMode: "upside", maxLeverage: 2000, topBand: 5000, bands: TURBO_BANDS_ETH, maxOiPerSide: 1_000_000_000, skewScale: 1_000_000_000, maxPositionSize: 5_000_000 },
  "EUR-USD-TURBO": { feed: "EUR", feeMode: "upside", maxLeverage: 5000, bands: oneBand(5000), maxOiPerSide: 1_000_000_000, skewScale: 1_000_000_000, maxPositionSize: 5_000_000 },
  "XAU-USD-TURBO": { feed: "XAU", feeMode: "upside", maxLeverage: 2500, bands: oneBand(2500), maxOiPerSide: 1_000_000_000, skewScale: 1_000_000_000, maxPositionSize: 5_000_000 },
};

/** The leverage the engine bands a position by: ceil(size / margin) (PerpEngineBase._applyBand). */
export const ceilDiv = (a, b) => (a + b - 1n) / b;

/**
 * The terms a fresh position of this leverage gets in `market` (its band's, resolved by the SDK's positionTerms):
 * liquidation threshold (bps of margin), Upside profit share (bps, before any discount) and minimum hold (s).
 */
export function termsFor(market, sizeUsd, marginUsd, overrides = {}) {
  const cfg = typeof market === "string" ? MARKETS[market] : market;
  const bands = cfg.bands ?? [];
  // Only the bands at or below the market's live maximum are open (the gate: PerpEngineExt.setLeverageBands plus
  // setMarket capping the maximum). A would-be open above the maximum is rejected by openFloat, not here.
  const t = sdkPositionTerms(bands, usdToWei(sizeUsd), usdToWei(marginUsd), {
    defaultShareBps: Number(DEFAULT_PROFIT_SHARE_BPS),
  });
  return {
    liquidationThresholdBps: overrides.liquidationThresholdBps ?? t.liquidationThresholdBps,
    profitShareBps: overrides.profitShareBps ?? t.profitShareBps,
    minHold: overrides.minHold ?? t.minHold,
  };
}

/**
 * Open fee of a Standard trade, exactly as PerpEngineBase._openFee: base on notional plus a skew surcharge when the
 * trade widens the skew, each bounded by 10% of margin. Upside markets charge nothing. All bigint (6-decimal USDC).
 */
export function openFeeWei({ feeMode, sizeWei, isLong, marginWei, longOiWei, shortOiWei, skewScaleWei }) {
  if (feeMode === "upside") return 0n;
  const absDiff = (a, b) => (a > b ? a - b : b - a);
  const skewBefore = absDiff(longOiWei, shortOiWei);
  let longOi = longOiWei;
  let shortOi = shortOiWei;
  if (isLong) longOi += sizeWei;
  else shortOi += sizeWei;
  const skewAfter = absDiff(longOi, shortOi);
  let fee = ceilDiv(sizeWei * BASE_FEE_BPS, BPS);
  if (skewAfter > skewBefore) {
    const denom = (longOi + shortOi > skewScaleWei ? longOi + shortOi : skewScaleWei) * BPS;
    fee += ceilDiv(sizeWei * MAX_SKEW_FEE_BPS * skewAfter, denom);
  }
  const cap = sdkFeeCap(marginWei);
  return fee < cap ? fee : cap;
}

/** Close fee of a Standard market before any discount (PerpEngineBase._closeFee). */
export function closeFeeWei(sizeWei, marginWei) {
  const base = ceilDiv(sizeWei * BASE_FEE_BPS, BPS);
  const cap = sdkFeeCap(marginWei);
  return base < cap ? base : cap;
}

/** PnL from the price move alone (SDK pricePnl, rounded against the trader), in 6-decimal USDC. */
export function pricePnlWei(sizeWei, entryWei, priceWei, isLong) {
  return sdkPricePnl(sizeWei, entryWei, priceWei, isLong);
}

/** The mid price at which a position is liquidated (SDK liquidationPrice), in 18 decimals; null = already, 0 = never. */
export function liquidationPriceWei(entryWei, marginWei, sizeWei, isLong, fundingOwedWei, thresholdBps) {
  return sdkLiquidationPrice(entryWei, marginWei, sizeWei, isLong, fundingOwedWei, thresholdBps);
}

/**
 * The fill price a keeper order gets at an oracle band `{ bid, ask, mid }` (floats): the mid in an Upside market,
 * else the ask for a buy / the bid for a sell (PerpEngineBase._fillOpen, _exitPrice). Returned as a float.
 */
export function fillPrice(feeMode, band_, isLong) {
  if (feeMode === "upside") return band_.mid;
  return isLong ? band_.ask : band_.bid;
}

/**
 * Settles the close of a whole position and reports the vault's balance change, reusing the SDK's settle(). Returns
 * everything a strategy needs to aggregate the house's result.
 *
 * `openFeePaidWei` is the (already discounted) open fee the trader paid on this position (0 for Upside); it feeds
 * the vault exactly as _collectFee split it. Vault delta is the change to HouseVault.totalHouseBalance over the
 * lifecycle; referral rewards and the liquidator fee are leakages out of the engine, reported separately.
 */
export function closeToVault({ feeMode, marginWei, sizeWei, entryWei, exitWei, isLong, fundingOwedWei = 0n, profitShareBps, referred = false, openFeePaidWei = 0n }) {
  const rawPnl = pricePnlWei(sizeWei, entryWei, exitWei, isLong) - fundingOwedWei;
  const s = sdkSettle({
    pnl: rawPnl,
    margin: marginWei,
    feeModel: feeMode === "upside" ? "upside" : "standard",
    profitShareBps: BigInt(profitShareBps ?? DEFAULT_PROFIT_SHARE_BPS),
    multiple: MAX_PROFIT_MULTIPLE,
    referred,
    referralDiscountBps: REFERRAL_DISCOUNT_BPS,
    referralShareBps: REFERRAL_SHARE_BPS,
  });
  // Vault balance change over open+close (see the per-case derivation in flow.md / PerpEngineBase._settle):
  let vault = 0n;
  let referral = s.toReferrer; // credited to the referrer's claimable, a leakage from the house
  // Open-fee contribution (Standard only): vault gets the fee less the referrer's share of it.
  const openReferral = referred && openFeePaidWei > 0n ? (openFeePaidWei * REFERRAL_SHARE_BPS) / BPS : 0n;
  vault += openFeePaidWei - openReferral;
  referral += openReferral;
  if (feeMode === "upside") {
    if (s.pnl >= 0n) vault += s.fee - s.pnl - s.toReferrer; // house keeps `fee`, pays out profit and the referrer skim
    else vault += -s.pnl; // the loss (<= margin) flows to the vault
  } else {
    const closeReferral = s.toReferrer;
    if (s.pnl >= 0n) vault += s.fee - closeReferral - s.pnl;
    else vault += -s.pnl + (s.fee - closeReferral);
  }
  // DRY minted on this close's net result (rebate base capped at 1% of notional). Reported for the Sybil strategy.
  const rebateAmount = s.pnl < 0n ? -s.pnl : s.pnl;
  const rebateBaseWei = rebateAmount < (sizeWei * REBATE_NOTIONAL_BPS) / BPS ? rebateAmount : (sizeWei * REBATE_NOTIONAL_BPS) / BPS;
  return { vaultDeltaWei: vault, payoutWei: s.payout, feeWei: s.fee, pnlWei: s.pnl, referralWei: referral, rebateBaseWei, rebateSignedWei: s.pnl < 0n ? -rebateBaseWei : rebateBaseWei };
}

/**
 * Settles a liquidation and reports the vault's gain (PerpEngineBase._tryLiquidate): the whole margin moves, 2% of
 * it to the liquidator and the rest to the vault. In a self-liquidating farm the liquidator fee returns to the
 * farmer (L-7), so it is reported separately rather than netted here.
 */
export function liquidationToVault(marginWei, sizeWei) {
  const liquidatorFee = (marginWei * LIQUIDATOR_FEE_BPS) / BPS;
  const toVault = marginWei - liquidatorFee;
  const rebateBaseWei = toVault < (sizeWei * REBATE_NOTIONAL_BPS) / BPS ? toVault : (sizeWei * REBATE_NOTIONAL_BPS) / BPS;
  return { vaultDeltaWei: toVault, liquidatorFeeWei: liquidatorFee, rebateSignedWei: -rebateBaseWei };
}

/** DRY minted (18 decimals) by a new net loss of `lossWei`, at a rebated-loss position on the decay curve (SDK). */
export function dryMinted(lossWei, totalRebatedLossWei = 0n) {
  return sdkRebateFor(lossWei, totalRebatedLossWei);
}

/** The live maximum leverage of a market, after the volatility guard (keeper/src/guard.mjs). */
export function liveMaxLeverage(marketName, guardActive) {
  const cfg = MARKETS[marketName];
  if (guardActive && (marketName === "BTC-USD-TURBO" || marketName === "ETH-USD-TURBO")) return Math.min(cfg.maxLeverage, GUARD_CAP_LEVERAGE);
  return cfg.maxLeverage;
}
