// The chart's median line (src/lib/depth.ts): the venues the oracle takes, the keeper's median rules, and the minute
// closes drawn one point per candle. Run from frontend/ with: node --test test/oracle-median.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { DEPTH_BASES, ORACLE_VENUES, VENUE_SYMBOLS, medianLine, oracleMedian, recordMinute, venueList } from "../src/lib/depth.ts";

const close = (a, b, eps = 1e-9) => Math.abs(a - b) <= eps;

test("the venues and symbols the line uses are the keeper's own (keeper/src/sources.mjs and feeds.mjs)", () => {
  const sources = readFileSync(new URL("../../keeper/src/sources.mjs", import.meta.url), "utf8");
  const feeds = readFileSync(new URL("../../keeper/src/feeds.mjs", import.meta.url), "utf8");
  const object = (name) => {
    const body = sources.match(new RegExp(`${name} = \\{([^}]*)\\}`))?.[1];
    assert.ok(body, `no default ${name} in keeper/src/sources.mjs`);
    return Object.fromEntries([...body.matchAll(/(\w+): "([^"]+)"/g)].map((m) => [m[1], m[2]]));
  };
  const coinbase = object("products");
  const bitstamp = object("pairs");
  const kraken = Object.fromEntries([...feeds.matchAll(/key: "(\w+)".*?wsSymbol: "([^"]+)"/g)].map((m) => [m[1], m[2]]));
  for (const base of DEPTH_BASES) {
    const want = [coinbase[base] ? "coinbase" : null, kraken[base] ? "kraken" : null, bitstamp[base] ? "bitstamp" : null].filter(Boolean);
    assert.deepEqual([...ORACLE_VENUES[base]], want, `${base}: the keeper prices it from ${want.join(", ")}`);
    if (coinbase[base]) assert.equal(VENUE_SYMBOLS[base].coinbase, coinbase[base]);
    if (bitstamp[base]) assert.equal(VENUE_SYMBOLS[base].bitstamp, bitstamp[base]);
    assert.equal(VENUE_SYMBOLS[base].kraken, kraken[base]);
  }
  // Gold: Kraken and Coinbase (PAXG); the euro: Kraken and Bitstamp.
  assert.deepEqual([...ORACLE_VENUES.XAU], ["coinbase", "kraken"]);
  assert.deepEqual([...ORACLE_VENUES.EUR], ["kraken", "bitstamp"]);
});

test("three venues: the median of those within 50 bp of the median of all; fewer than two agreeing give nothing", () => {
  assert.deepEqual(oracleMedian([100, 100.2, 100.1], 3, null), { value: 100.1, agreed: true });
  // 101 is 98 bp from the median of all three (100.02): left out, the other two's median remains.
  const r = oracleMedian([100, 100.02, 101], 3, null);
  assert.ok(r && close(r.value, 100.01) && r.agreed);
  // Two of three, within 50 bp of each other: their median (the mean).
  assert.ok(close(oracleMedian([100, 100.3], 3, null).value, 100.15));
  assert.equal(oracleMedian([100, 101], 3, null), null);
  // One venue of three never prices it alone, near the last agreed price or not.
  assert.equal(oracleMedian([100], 3, 100), null);
  assert.equal(oracleMedian([], 3, 100), null);
  assert.equal(oracleMedian([NaN, 0, -1], 3, 100), null);
});

test("two venues listing a feed: one quiet leaves the other within 25 bp of the last agreed price; a sole venue stands", () => {
  assert.deepEqual(oracleMedian([100.1], 2, 100), { value: 100.1, agreed: false }); // 10 bp from 100
  assert.equal(oracleMedian([100.3], 2, 100), null); // 30 bp
  assert.equal(oracleMedian([100.1], 2, null), null); // no agreed price yet
  assert.deepEqual(oracleMedian([100.1], 1, null), { value: 100.1, agreed: false });
  assert.ok(close(oracleMedian([100, 100.4], 2, null).value, 100.2));
  assert.equal(oracleMedian([100, 100.6], 2, null), null); // 60 bp apart
});

test("one close a minute: the last sample of each minute, oldest first, older samples ignored, at most `keep`", () => {
  const closes = [];
  recordMinute(closes, 120, 1);
  recordMinute(closes, 150, 2);
  recordMinute(closes, 179, 3);
  recordMinute(closes, 180, 4);
  recordMinute(closes, 60, 9); // late: ignored
  assert.deepEqual(closes, [{ time: 120, value: 3 }, { time: 180, value: 4 }]);
  for (let m = 4; m < 10; m += 1) recordMinute(closes, m * 60, m, 3);
  assert.deepEqual(closes.map((c) => c.time), [420, 480, 540]);
});

test("the line has one point per candle, at the candle's time; a missed candle is blank, not drawn across", () => {
  const closes = [
    { time: 0, value: 10 },
    { time: 60, value: 11 },
    { time: 120, value: 12 },
    { time: 300, value: 15 },
  ];
  assert.deepEqual(medianLine(closes, 60), [{ time: 0, value: 10 }, { time: 60, value: 11 }, { time: 120, value: 12 }, { time: 180 }, { time: 300, value: 15 }]);
  // Five-minute candles: the last close of 0-4 min, then 5 min (one candle later, so no blank).
  assert.deepEqual(medianLine(closes, 300), [{ time: 0, value: 12 }, { time: 300, value: 15 }]);
  assert.deepEqual(medianLine([{ time: 0, value: 4 }], 60, true), [{ time: 0, value: 0.25 }]);
  assert.deepEqual(medianLine([], 60), []);
});

test("venue names as a list", () => {
  assert.equal(venueList(["coinbase", "kraken", "bitstamp"]), "Coinbase, Kraken and Bitstamp");
  assert.equal(venueList(["kraken", "bitstamp"]), "Kraken and Bitstamp");
  assert.equal(venueList(["kraken"]), "Kraken");
  assert.equal(venueList([]), "");
});
