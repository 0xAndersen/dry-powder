// Unit tests for protocol v3.3 in the SDK: leverage bands (PerpEngineBase._applyBand), the per-position terms they
// set, and quote() on a banded Turbo market with the client's reads stubbed. No network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DryPowder, DryPowderError, assessRisk, bandFor, bandLeverage, liquidationPrice, mergedPosition, positionTerms, price, usd } from "../dist/index.js";

const band = (maxLeverage, liquidationThresholdBps, profitShareBps, minHold) => ({ maxLeverage, liquidationThresholdBps, profitShareBps, minHold });
// contracts/script/Deploy.s.sol turboBands(false): the BTC Turbo schedule.
const BTC_BANDS = [band(1000, 9000, 2000, 0), band(2000, 9000, 2600, 10), band(3000, 8000, 2600, 10), band(5000, 8000, 4200, 10)];
const M = usd(10);

test("the band is the first whose top reaches ceil(size / margin): exactly at a top is in it, one unit more is in the next", () => {
  assert.equal(bandLeverage(usd(10_000), M), 1000n);
  assert.equal(bandLeverage(usd(10_000) + 1n, M), 1001n);
  for (const [lev, next] of [[1000, 2000], [2000, 3000], [3000, 5000]]) {
    assert.equal(bandFor(BTC_BANDS, M * BigInt(lev), M).maxLeverage, lev, `${lev}x is in its own band`);
    assert.equal(bandFor(BTC_BANDS, M * BigInt(lev) + 1n, M).maxLeverage, next, `just above ${lev}x is in the next`);
  }
  assert.equal(bandFor(BTC_BANDS, M, M).maxLeverage, 1000, "1x");
  assert.equal(bandFor(BTC_BANDS, M * 5000n, M).maxLeverage, 5000);
  assert.equal(bandFor(BTC_BANDS, M * 9000n, M).maxLeverage, 5000, "above the top band: the top band");
  assert.equal(bandFor([], M * 5000n, M), null, "no bands");
});

test("terms: the band's for a new position, the stricter of each on an addition, the defaults without bands", () => {
  assert.deepEqual(positionTerms(BTC_BANDS, M * 5000n, M), { liquidationThresholdBps: 8000, profitShareBps: 4200, minHold: 10 });
  assert.deepEqual(positionTerms(BTC_BANDS, M * 1000n, M), { liquidationThresholdBps: 9000, profitShareBps: 2000, minHold: 0 });
  // 5000x, then 10 more at 1000x: 60,000 on 20 is 3000x; the share stays 42%.
  const held = positionTerms(BTC_BANDS, usd(50_000), M);
  assert.deepEqual(positionTerms(BTC_BANDS, usd(60_000), usd(20), { held }), { liquidationThresholdBps: 8000, profitShareBps: 4200, minHold: 10 });
  // 1000x, then 30,000 more on 10: 40,000 on 20 is 2000x.
  const low = positionTerms(BTC_BANDS, usd(10_000), M);
  assert.deepEqual(positionTerms(BTC_BANDS, usd(40_000), usd(20), { held: low }), { liquidationThresholdBps: 9000, profitShareBps: 2600, minHold: 10 });
  // No bands: the held position's own terms, else 90%, the engine's share and no hold.
  assert.deepEqual(positionTerms([], usd(50_000), M, { defaultShareBps: 2000 }), { liquidationThresholdBps: 9000, profitShareBps: 2000, minHold: 0 });
  assert.deepEqual(positionTerms([], usd(60_000), usd(20), { held }), held);
});

test("liquidation at the position's threshold: 5000x at 80% is a 0.016% move", () => {
  const entry = price(100_000);
  assert.equal(liquidationPrice(entry, M, usd(50_000), true, 0n, 8000), price(99_984));
  assert.equal(liquidationPrice(entry, M, usd(50_000), false, 0n, 8000n), price(100_016));
  assert.equal(liquidationPrice(entry, M, usd(50_000), true), price(99_982), "the default 90%");
  const r = assessRisk({ entry, size: usd(50_000), margin: M, isLong: true, feeModel: "upside", profitShareBps: 4200n, liquidationThresholdBps: 8000, minHold: 10 });
  assert.equal(r.liquidationPrice, price(99_984));
  assert.ok(Math.abs(r.liquidationMove - 0.00016) < 1e-12);
  assert.equal(r.liquidationThresholdBps, 8000);
  assert.equal(r.minHold, 10);
  assert.equal(r.shareAtCap, usd(42), "42% of the 100 cap");
  assert.equal(r.maxProfit, usd(58));
  const merged = mergedPosition({ position: { size: usd(50_000), margin: M, entry, isLong: true }, add: { size: usd(10_000), margin: M, price: entry }, liquidationThresholdBps: 8000 });
  assert.equal(merged.liquidationPrice, liquidationPrice(entry, usd(20), usd(60_000), true, 0n, 8000));
});

// ── quote() on a banded Turbo market ──

const ACCOUNT = "0x00000000000000000000000000000000000000aa";
const DEPLOYMENT = { chainId: 31337, rpcUrl: "http://127.0.0.1:1", engine: `0x${"e".repeat(40)}`, lens: `0x${"f".repeat(40)}`, vault: `0x${"a".repeat(40)}`, token: `0x${"b".repeat(40)}`, usdc: `0x${"c".repeat(40)}` };
const id = (n) => `0x${n.repeat(64)}`;
const TURBO = id("2");

async function client({ referrer = "0x0000000000000000000000000000000000000000", positions = [], maxLeverageNow = 5000n, maxPositionSize = usd(5_000_000) } = {}) {
  const px = { mid: price(100_000), bid: price(99_990), ask: price(100_010), publishTime: 999n };
  const turbo = { symbol: "BTC-USD-TURBO", feeMode: 1, maxLeverage: 5000, enabled: true, invert: false, expiry: 0n, quoteFeedId: id("0"), settlementPrice: 0n, longOi: 0n, shortOi: 0n, maxOiPerSide: usd(1e9), maxPositionSize };
  const reads = {
    getMarkets: () => [{ id: TURBO, market: turbo, fundingRate: 0n, hasPrice: true, price: px, bands: BTC_BANDS, maxLeverageNow }],
    getTraderPositions: () => positions,
    quoteOpenFee: () => 0n,
    executionFee: () => usd(0.1),
    minMargin: () => usd(5),
    maxProfitMultiple: () => 10n,
    baseFeeBps: () => 5n,
    maxSkewFeeBps: () => 10n,
    profitShareBps: () => 2000n,
    referralDiscountBps: () => 500n,
    referralShareBps: () => 1000n,
    referrerOf: () => referrer,
  };
  const dp = await DryPowder.connect({ deployment: DEPLOYMENT, agentAccount: ACCOUNT });
  dp.publicClient.readContract = async ({ functionName, args }) => {
    if (!reads[functionName]) throw new Error(`unstubbed read ${functionName}`);
    return reads[functionName](args ?? []);
  };
  dp.publicClient.getBlock = async () => ({ timestamp: 1_000_000n, baseFeePerGas: 20n * 10n ** 9n });
  return dp;
}

test("quote at 5000x in a banded market: its band's threshold, share and hold, in the numbers and the fee note", async () => {
  const dp = await client();
  const m = await dp.market("BTC-TURBO");
  assert.equal(m.bands.length, 4);
  assert.equal(m.maxLeverageNow, 5000);
  assert.equal(m.maxPositionSize, usd(5_000_000));
  const q = await dp.quote({ market: "BTC-TURBO", side: "long", margin: M, leverage: 5000 });
  assert.deepEqual(q.terms, { liquidationThresholdBps: 8000, profitShareBps: 4200, minHold: 10 });
  assert.equal(q.profitShareBps, 4200);
  assert.equal(q.risk.liquidationPrice, price(99_984));
  assert.equal(q.risk.maxProfit, usd(58));
  assert.match(q.feeNote, /42% of its profit/);
  assert.match(q.feeNote, /80% loss/);
  assert.match(q.feeNote, /10 s after it fills/);
  // 1000x is the v3.2 deal: 90%, 20%, no hold.
  const low = await dp.quote({ market: "BTC-TURBO", side: "long", margin: M, leverage: 1000 });
  assert.deepEqual(low.terms, { liquidationThresholdBps: 9000, profitShareBps: 2000, minHold: 0 });
  assert.doesNotMatch(low.feeNote, /after it fills/);
  // A referrer takes 5% off the band's share.
  const referred = await (await client({ referrer: "0x00000000000000000000000000000000000000bb" })).quote({ market: "BTC-TURBO", side: "short", margin: M, leverage: 5000 });
  assert.equal(referred.profitShareBps, 3990);
});

test("quote refuses what the engine would: above the guardian's cap, past the position cap; an addition keeps the stricter terms", async () => {
  const capped = await client({ maxLeverageNow: 1000n });
  await assert.rejects(capped.quote({ market: "BTC-TURBO", side: "long", margin: M, leverage: 1001 }), (e) => e instanceof DryPowderError && e.code === "LeverageOutOfRange" && /capped at 1000x/.test(e.message));
  assert.equal((await capped.quote({ market: "BTC-TURBO", side: "long", margin: M, leverage: 1000 })).terms.minHold, 0);

  const big = await client();
  await assert.rejects(big.quote({ market: "BTC-TURBO", side: "long", margin: usd(1_001), leverage: 5000 }), (e) => e.code === "PositionTooLarge");

  // Held: 5000x at 80% / 42% / 10 s. Adding 10 at 1000x leaves 3000x, whose band is looser on the share.
  const held = {
    position: { trader: ACCOUNT, priceId: TURBO, isLong: true, size: usd(50_000), margin: M, entryPrice: price(100_000), entryFundingIndex: 0n, openedAt: 900n, tpOrderId: 0, slOrderId: 0, closeOrderId: 0, liquidationThresholdBps: 8000, profitShareBps: 4200, minHold: 10 },
    fundingOwed: 0n,
    liquidationPrice: price(99_984),
    liquidationThresholdBps: 8000n,
    profitShareBps: 4200n,
    holdUntil: 910n,
  };
  const dp = await client({ positions: [held] });
  const [p] = await dp.positions();
  assert.deepEqual(p.terms, { liquidationThresholdBps: 8000, profitShareBps: 4200, minHold: 10 });
  assert.equal(p.holdUntil, 910);
  const q = await dp.quote({ market: "BTC-TURBO", side: "long", margin: M, leverage: 1000 });
  assert.deepEqual(q.terms, { liquidationThresholdBps: 8000, profitShareBps: 4200, minHold: 10 });
  assert.equal(q.afterFill.liquidationPrice, liquidationPrice(price(100_000), usd(20), usd(60_000), true, 0n, 8000));
  // The cap counts the position as the fill leaves it.
  await assert.rejects((await client({ positions: [held], maxPositionSize: usd(55_000) })).quote({ market: "BTC-TURBO", side: "long", margin: M, leverage: 1000 }), (e) => e.code === "PositionTooLarge");
});
