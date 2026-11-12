// Leverage bands (v3.3) as the engine applies them, and the one line the trade sheet and the ticket say above 1000x.
// Run from frontend/ with: node --test test/bands.test.mjs
import assert from "node:assert/strict";
import test from "node:test";
import { bandFor, bandTermsLine, liquidationPrice, movePct, positionTerms, ratio } from "../src/lib/math.ts";

const usd = (n) => BigInt(Math.round(n * 1e6));
const px = (n) => BigInt(n) * 10n ** 18n;
const band = (maxLeverage, liquidationThresholdBps, profitShareBps, minHold) => ({ maxLeverage, liquidationThresholdBps, profitShareBps, minHold });
// contracts/script/Deploy.s.sol turboBands(false): BTC Turbo.
const BTC = [band(1000, 9000, 2000, 5), band(2000, 9000, 2600, 10), band(3000, 8000, 2600, 10), band(5000, 8000, 4200, 10)];
const M = usd(10);

test("the band is the first whose top reaches ceil(size / margin)", () => {
  for (const [lev, next] of [[1000, 2000], [2000, 3000], [3000, 5000]]) {
    assert.equal(bandFor(BTC, M * BigInt(lev), M).maxLeverage, lev);
    assert.equal(bandFor(BTC, M * BigInt(lev) + 1n, M).maxLeverage, next, `one unit past ${lev}x`);
  }
  assert.equal(bandFor(BTC, M * 6000n, M).maxLeverage, 5000, "above the top band: the top band");
  assert.equal(bandFor([], M * 5000n, M), null);
  assert.equal(bandFor(BTC, M, 0n), null, "no margin yet");
});

test("terms: the band's, the stricter of each when adding to a position, the defaults without bands", () => {
  const top = positionTerms(BTC, M * 5000n, M, { defaultShareBps: 2000 });
  assert.deepEqual(top, { liquidationThresholdBps: 8000, profitShareBps: 4200, minHold: 10 });
  // Adding at 1000x to a 5000x position: 3000x merged, the share stays 42%.
  assert.deepEqual(positionTerms(BTC, usd(60_000), usd(20), { held: top, defaultShareBps: 2000 }), top);
  // Adding at 3000x to a 1000x position: 2000x merged.
  const low = positionTerms(BTC, usd(10_000), M, { defaultShareBps: 2000 });
  assert.deepEqual(positionTerms(BTC, usd(40_000), usd(20), { held: low, defaultShareBps: 2000 }), { liquidationThresholdBps: 9000, profitShareBps: 2600, minHold: 10 });
  assert.deepEqual(positionTerms([], usd(50_000), M, { defaultShareBps: 2000 }), { liquidationThresholdBps: 9000, profitShareBps: 2000, minHold: 0 });
});

test("the liquidation price at the band's threshold", () => {
  assert.equal(liquidationPrice(px(100_000), M, usd(50_000), true, 0n, 8000), px(99_984));
  assert.equal(liquidationPrice(px(100_000), M, usd(50_000), false, 0n, 8000n), px(100_016));
  assert.equal(liquidationPrice(px(100_000), M, usd(50_000), true), px(99_982), "90% by default");
});

test("the band line: the move, the house's share and the hold", () => {
  const move = ratio(px(100_000) - liquidationPrice(px(100_000), M, usd(50_000), true, 0n, 8000), px(100_000));
  assert.equal(movePct(move), "0.016%");
  assert.equal(bandTermsLine(5000, move, 4200, 10), "At 5000x a 0.016% move against you liquidates it, and a win pays a 42% share of its profit. Exits wait 10 seconds after it opens; liquidation never waits.");
  assert.equal(bandTermsLine(2000, 0.00045, 3990, 10), "At 2000x a 0.045% move against you liquidates it, and a win pays a 39.9% share of its profit. Exits wait 10 seconds after it opens; liquidation never waits.");
  assert.equal(bandTermsLine(2500, 0.00036, 2000, 0), "At 2500x a 0.036% move against you liquidates it, and a win pays a 20% share of its profit.");
  assert.equal(bandTermsLine(1500, 0.0006, null, 1), "At 1500x a 0.060% move against you liquidates it. Exits wait 1 second after it opens; liquidation never waits.");
});
