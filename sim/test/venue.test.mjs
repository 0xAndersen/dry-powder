// Unit tests for the venue model against values computed by hand from the contracts (PerpEngineBase._openFee,
// _closeFee, _settle, _tryLiquidate; PositionMath.liquidationPrice; Deploy.turboBands), and conservation checks.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  openFeeWei, closeFeeWei, closeToVault, liquidationToVault, liquidationPriceWei, termsFor,
  usdToWei, priceToWei, weiToUsd, BPS, MARKETS,
} from "../src/venue.mjs";

const U = usdToWei; // dollars -> 6-decimal wei

test("open fee: base only when the trade does not widen the skew", () => {
  // Book already long-heavy; a short of $100k narrows the skew, so only the 5 bp base fee applies.
  const fee = openFeeWei({ feeMode: "standard", sizeWei: U(100_000), isLong: false, marginWei: U(1_000), longOiWei: U(500_000), shortOiWei: 0n, skewScaleWei: U(250_000) });
  assert.equal(fee, U(50)); // ceil(100000 * 5 / 10000) = 50 USDC
});

test("open fee: base + skew surcharge into an empty book", () => {
  // $100k long, empty book, skewScale $250k: base 50 + surcharge ceil(size*10*skewAfter/(denom*BPS)) = 40 -> 90.
  const fee = openFeeWei({ feeMode: "standard", sizeWei: U(100_000), isLong: true, marginWei: U(1_000), longOiWei: 0n, shortOiWei: 0n, skewScaleWei: U(250_000) });
  assert.equal(fee, U(90));
});

test("open fee: capped at 10% of margin at high leverage", () => {
  // $1,000,000 notional on $1,000 margin: base alone is $500, capped to 10% * 1000 = $100.
  const fee = openFeeWei({ feeMode: "standard", sizeWei: U(1_000_000), isLong: true, marginWei: U(1_000), longOiWei: U(1_000_000), shortOiWei: 0n, skewScaleWei: U(250_000) });
  assert.equal(fee, U(100));
});

test("open fee: zero in an Upside market", () => {
  assert.equal(openFeeWei({ feeMode: "upside", sizeWei: U(1_000_000), isLong: true, marginWei: U(1_000), longOiWei: 0n, shortOiWei: 0n, skewScaleWei: U(1e9) }), 0n);
});

test("close fee: 5 bp of notional, capped at 10% of margin", () => {
  assert.equal(closeFeeWei(U(100_000), U(1_000)), U(50));
  assert.equal(closeFeeWei(U(1_000_000), U(1_000)), U(100)); // capped
});

test("Upside winning close: house keeps the 20% profit share", () => {
  // $10k long, 10x on $1k margin, +5% move: profit $500, share 20% -> fee $100, payout $1400, vault pays $400 net.
  const r = closeToVault({ feeMode: "upside", marginWei: U(1_000), sizeWei: U(10_000), entryWei: priceToWei(100_000), exitWei: priceToWei(105_000), isLong: true, profitShareBps: 2000 });
  assert.equal(r.pnlWei, U(500));
  assert.equal(r.feeWei, U(100));
  assert.equal(r.payoutWei, U(1_400));
  assert.equal(r.vaultDeltaWei, U(-400));
});

test("Upside losing close: no fee, the loss (<= margin) flows to the vault", () => {
  const r = closeToVault({ feeMode: "upside", marginWei: U(1_000), sizeWei: U(10_000), entryWei: priceToWei(100_000), exitWei: priceToWei(97_000), isLong: true, profitShareBps: 2000 });
  assert.equal(r.pnlWei, U(-300)); // -3% * $10k
  assert.equal(r.feeWei, 0n);
  assert.equal(r.vaultDeltaWei, U(300));
  assert.equal(r.payoutWei, U(700));
});

test("profit cap at 10x margin truncates an Upside win", () => {
  // +200% move on $10k would be $20k profit; capped at 10 * $1k = $10k before the share.
  const r = closeToVault({ feeMode: "upside", marginWei: U(1_000), sizeWei: U(10_000), entryWei: priceToWei(100_000), exitWei: priceToWei(300_000), isLong: true, profitShareBps: 2000 });
  assert.equal(r.pnlWei, U(10_000)); // capped
  assert.equal(r.feeWei, U(2_000)); // 20% of the capped $10k
});

test("liquidation: 2% to the liquidator, the rest to the vault", () => {
  const r = liquidationToVault(U(1_000), U(1_000_000));
  assert.equal(r.liquidatorFeeWei, U(20));
  assert.equal(r.vaultDeltaWei, U(980));
});

test("liquidation price: 0.09% below entry for a 1000x long at the 90% threshold", () => {
  const liq = liquidationPriceWei(priceToWei(100_000), U(1_000), U(1_000_000), true, 0n, 9000);
  assert.equal(Number(liq) / 1e18, 99_910); // 100000 * (1 - 0.9/1000)
});

test("band terms resolve to the right Turbo band (Deploy.turboBands)", () => {
  // BTC Turbo: 1000x band 90%/20%/5s; 2000x band 90%/26%/10s; 3000x band 80%/26%/10s; 5000x band 80%/42%/10s.
  assert.deepEqual(termsFor("BTC-USD-TURBO", 1_000_000, 1_000), { liquidationThresholdBps: 9000, profitShareBps: 2000, minHold: 5 }); // 1000x
  assert.deepEqual(termsFor("BTC-USD-TURBO", 1_500_000, 1_000), { liquidationThresholdBps: 9000, profitShareBps: 2600, minHold: 10 }); // 1500x -> 2000 band
  assert.deepEqual(termsFor("BTC-USD-TURBO", 5_000_000, 1_000), { liquidationThresholdBps: 8000, profitShareBps: 4200, minHold: 10 }); // 5000x
  // ETH Turbo shares differ (29% / 31% / 48%).
  assert.equal(termsFor("ETH-USD-TURBO", 5_000_000, 1_000).profitShareBps, 4800);
});

test("conservation: trader net gain + vault delta + referral == 0 on a full Upside close", () => {
  for (const [exit, isLong] of [[105_000, true], [97_000, true], [130_000, true], [95_000, false]]) {
    const r = closeToVault({ feeMode: "upside", marginWei: U(1_000), sizeWei: U(10_000), entryWei: priceToWei(100_000), exitWei: priceToWei(exit), isLong, profitShareBps: 2600, referred: true });
    const traderNet = r.payoutWei - U(1_000); // what the trader gained over their margin
    assert.equal(traderNet + r.vaultDeltaWei + r.referralWei, 0n, `exit ${exit} long=${isLong}`);
  }
});

test("fixed-point helpers round-trip", () => {
  assert.equal(weiToUsd(U(1234.56)), 1234.56);
  assert.equal(priceToWei(100_000), 100_000n * 10n ** 18n);
  assert.equal(priceToWei(0.0065), 65n * 10n ** 14n); // 0.0065 * 1e18
});

test("every launch market is present with its fee mode and caps", () => {
  assert.equal(Object.keys(MARKETS).length, 10); // 6 Standard majors + ETH-BTC/future are off-model here; 4 Turbo
  assert.equal(MARKETS["BTC-USD-TURBO"].feeMode, "upside");
  assert.equal(MARKETS["BTC-USD-TURBO"].maxLeverage, 2000); // opens at 2000x; 5000x gated
  assert.equal(MARKETS["BTC-USD-TURBO"].maxPositionSize, 5_000_000);
});
