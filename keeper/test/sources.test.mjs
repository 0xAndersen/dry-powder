import assert from "node:assert/strict";
import { test } from "node:test";
import { makeMedianSource } from "../src/sources.mjs";

const feed = { key: "BTC" };
const fixed = (name, bid, ask, keys) => ({ name, keys, poll: async () => {}, quote: () => (bid === null ? null : { bid, ask, at: Date.now() }) });
/** A venue whose quote the test moves. */
const movable = (name, keys) => {
  let q = null;
  return { name, keys, poll: async () => {}, quote: () => q, set: (bid, ask) => (q = bid === null ? null : { bid, ask, at: Date.now() }) };
};

test("three agreeing venues: the median mid, the widest band", () => {
  const src = makeMedianSource([fixed("a", 99_990, 100_010), fixed("b", 100_000, 100_020), fixed("c", 99_980, 100_000)]);
  const q = src.quote(feed);
  assert.equal((q.bid + q.ask) / 2, 100_000);
  assert.equal(q.ask - q.bid, 20);
  assert.equal(q.sources, 3);
});

test("one venue pushed 1% away is ignored", () => {
  const src = makeMedianSource([fixed("a", 101_000, 101_010), fixed("b", 100_000, 100_010), fixed("c", 100_002, 100_012)]);
  const q = src.quote(feed);
  assert.ok(Math.abs((q.bid + q.ask) / 2 - 100_006) < 1e-6);
  assert.equal(q.sources, 2);
});

test("two venues that disagree: no price at all", () => {
  let flagged = null;
  const src = makeMedianSource([fixed("a", 100_000, 100_010), fixed("b", 101_000, 101_010)], { onDisagree: (f, mids) => (flagged = mids) });
  assert.equal(src.quote(feed), null);
  assert.equal(flagged.length, 2);
});

test("a market only one venue lists keeps working", () => {
  const src = makeMedianSource([fixed("a", 1.0801, 1.0802, ["BTC"]), fixed("b", null, null, ["ETH"])]);
  assert.equal(src.quote(feed).bid, 1.0801);
});

test("two of three listing venues gone at once: no price, rather than the third alone", () => {
  let lone = null;
  const src = makeMedianSource([fixed("a", 100_000, 100_010, ["BTC"]), fixed("b", null, null, ["BTC"]), fixed("c", null, null, ["BTC"])], { onLone: (f, info) => (lone = info) });
  assert.equal(src.quote(feed), null);
  assert.equal(lone.listed, 3);
});

test("one of two listing venues quiet (FX on a weekend): the lone quote counts only near the last agreed price", () => {
  const eur = { key: "EUR" };
  const a = movable("a", ["EUR"]);
  const b = movable("b", ["EUR"]);
  const src = makeMedianSource([a, b], { loneDriftBps: 25 });
  // Nothing agreed yet: a lone venue sets no price.
  a.set(1.08, 1.0801);
  assert.equal(src.quote(eur), null);
  // Both agree: that becomes the reference.
  b.set(1.0801, 1.0802);
  assert.ok(src.quote(eur));
  // b goes quiet; a drifts 10 bp: still trusted.
  b.set(null, null);
  a.set(1.0811, 1.0812);
  assert.equal(src.quote(eur).bid, 1.0811);
  // a alone runs 1% away: paused.
  a.set(1.0909, 1.091);
  assert.equal(src.quote(eur), null);
});

test("the primary must poll; the others are best effort", async () => {
  const failing = { name: "x", poll: async () => { throw new Error("down"); }, quote: () => null };
  await makeMedianSource([fixed("a", 1, 2), failing]).poll();
  await assert.rejects(makeMedianSource([failing, fixed("a", 1, 2)]).poll());
});
