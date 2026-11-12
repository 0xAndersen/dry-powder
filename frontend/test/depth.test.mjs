// The depth view's arithmetic (src/lib/depth.ts): books, the merged ladder, depth, flow, volatility and liquidation odds.
// Run from frontend/ with: node --test test/depth.test.mjs
import assert from "node:assert/strict";
import test from "node:test";
import {
  applyLevels,
  depthWithin,
  emptyBook,
  flow,
  ladder,
  liquidationDistanceBp,
  depthBaseOf,
  marksAt,
  median,
  normCdf,
  roomBp,
  quoteOf,
  replaceSide,
  sigma1sBp,
  stepFor,
  touchProbability,
  truncateSide,
} from "../src/lib/depth.ts";

const book = (bids, asks) => {
  const b = emptyBook();
  replaceSide(b.bids, bids);
  replaceSide(b.asks, asks);
  return b;
};

test("levels apply and a zero size removes one; a depth-limited side keeps its best levels", () => {
  const b = book([[100, 1], [99, 2]], [[101, 1]]);
  applyLevels(b.bids, [[99, 0], [98, 3]]);
  assert.deepEqual([...b.bids.entries()].sort((x, y) => y[0] - x[0]), [[100, 1], [98, 3]]);
  applyLevels(b.asks, [[102, 1], [103, 1], [104, 1]]);
  truncateSide(b.asks, 2, false);
  assert.deepEqual([...b.asks.keys()].sort(), [101, 102]);
  truncateSide(b.bids, 1, true);
  assert.deepEqual([...b.bids.keys()], [100]);
});

test("a quote is the best bid and ask with its spread; a crossed or empty book has none", () => {
  const q = quoteOf(book([[99.99, 1]], [[100.01, 1]]));
  assert.equal(q.mid, 100);
  assert.ok(Math.abs(q.spreadBp - 2) < 1e-9);
  assert.equal(quoteOf(book([[101, 1]], [[100, 1]])), null);
  assert.equal(quoteOf(emptyBook()), null);
});

test("the median of venue mids, as the oracle takes it", () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 2, 3]), 2.5);
  assert.equal(median([]), null);
});

test("ladder buckets sum the venues, bids round down and asks up, highest price first", () => {
  const books = {
    coinbase: book([[99.4, 1], [98.2, 2]], [[100.6, 1]]),
    kraken: book([[99.9, 0.5]], [[100.1, 3], [101.9, 1]]),
  };
  const rows = ladder(books, 100, 1, 2);
  assert.deepEqual(rows.map((r) => r.price), [102, 101, 100, 99, 98]); // two buckets either side of 100
  const at = (p) => rows.find((r) => r.price === p);
  assert.equal(at(99).bidTotal, 1.5); // 99.4 and 99.9 round down to 99
  assert.equal(at(99).bids.coinbase, 1);
  assert.equal(at(99).bids.kraken, 0.5);
  assert.equal(at(101).askTotal, 4); // 100.6 and 100.1 round up to 101
  assert.equal(at(102).asks.kraken, 1);
  assert.equal(at(98).bidTotal, 2);
});

test("bucket sizes are 1, 2 or 5 times a power of ten near the asked width", () => {
  assert.equal(stepFor(73_400, 0.5), 5); // 0.5 bp of 73,400 is 3.67
  assert.equal(stepFor(3_960, 0.5), 0.2);
  assert.equal(stepFor(1.107, 0.5), 0.0001);
});

test("depth within a band in dollars, and the tilt toward bids or asks", () => {
  const books = { coinbase: book([[99.95, 10], [99, 100]], [[100.05, 5]]) };
  const d = depthWithin(books, 100, 10); // 10 bp: 99.9 to 100.1
  assert.ok(Math.abs(d.bidUsd - 999.5) < 1e-6);
  assert.ok(Math.abs(d.askUsd - 500.25) < 1e-6);
  assert.ok(d.imbalance > 0.33 && d.imbalance < 0.34);
});

test("taker flow sums buys and sells since a time", () => {
  const trades = [
    { t: 1_000, venue: "kraken", side: "buy", price: 100, size: 2 },
    { t: 2_000, venue: "coinbase", side: "sell", price: 100, size: 1 },
    { t: 500, venue: "bitstamp", side: "buy", price: 100, size: 9 },
  ];
  assert.deepEqual(flow(trades, 900), { buyUsd: 200, sellUsd: 100, deltaUsd: 100, count: 2 });
});

test("one-second volatility in bp from a run of mids", () => {
  const mids = [];
  let p = 100;
  for (let i = 0; i < 400; i += 1) {
    p *= Math.exp((i % 2 ? 1 : -1) * 1e-4); // alternating ±1 bp
    mids.push(p);
  }
  assert.ok(Math.abs(sigma1sBp(mids) - 1) < 0.01);
  assert.equal(sigma1sBp([100, 101]), null);
});

test("liquidation distance and the odds of touching it", () => {
  assert.equal(liquidationDistanceBp(1000, 9000), 9); // 90% at 1000x: a 9 bp move
  assert.equal(liquidationDistanceBp(5000, 8000), 1.6);
  assert.ok(Math.abs(normCdf(0) - 0.5) < 1e-7 && Math.abs(normCdf(1.96) - 0.975) < 1e-3);
  // 0.5 bp a second for 60 s is 3.87 bp a minute: 9 bp away is 2.33 sigma, two-sided reflection gives about 2%.
  const p = touchProbability(9, 0.5, 60);
  assert.ok(p > 0.015 && p < 0.025, `p=${p}`);
  assert.ok(touchProbability(1.6, 0.5, 60) > 0.6);
  assert.equal(touchProbability(0, 0.5, 60), 1);
});

test("which books price a market, the marks in a ladder row, and the room a position has", () => {
  assert.equal(depthBaseOf("BTC", false), "BTC");
  assert.equal(depthBaseOf("XAU", false), "XAU");
  assert.equal(depthBaseOf("BTC", true), null); // a cross is priced from two feeds
  assert.equal(depthBaseOf("JPY", false), null);
  assert.equal(depthBaseOf(undefined, false), null);
  const marks = [
    { price: 100.24, label: "stop", tone: "warn" },
    { price: 100.26, label: "liq", tone: "short" },
    { price: 101, label: "entry", tone: "muted" },
  ];
  // Rows are 0.5 wide: the row at 100 holds [99.75, 100.25), the row at 100.5 holds [100.25, 100.75).
  assert.deepEqual(marksAt(marks, 100, 0.5).map((m) => m.label), ["stop"]);
  assert.deepEqual(marksAt(marks, 100.5, 0.5).map((m) => m.label), ["liq"]);
  assert.deepEqual(marksAt(marks, 101, 0.5).map((m) => m.label), ["entry"]);
  // Room is measured in the direction that hurts: down for a long, up for a short.
  assert.ok(Math.abs(roomBp(100, 99.91, true) - 9) < 1e-9);
  assert.ok(Math.abs(roomBp(100, 100.09, false) - 9) < 1e-9);
  assert.ok(roomBp(100, 100.5, true) < 0); // a long's level above the price is not room, it is a target
  assert.ok(Number.isNaN(roomBp(0, 1, true)));
});
