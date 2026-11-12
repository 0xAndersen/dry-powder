// The tape's last move (src/lib/kraken.ts): a cross or an inverted pair moves when either leg moves.
// Run from frontend/ with: node --test test/tape.test.mjs
import assert from "node:assert/strict";
import test from "node:test";
import { composeTicker } from "../src/lib/kraken.ts";

test("a composed price carries the later of its legs' last moves", () => {
  const base = { bid: 100, ask: 101, last: 100.5, changedAt: 1_000 };
  const quote = { bid: 2, ask: 2.01, last: 2.005, changedAt: 5_000 };
  assert.equal(composeTicker(base, null, false)?.changedAt, 1_000);
  assert.equal(composeTicker(base, quote, false)?.changedAt, 5_000);
  assert.equal(composeTicker(base, null, true)?.changedAt, 1_000);
  // A ticker with no record of moving says nothing about it.
  assert.equal(composeTicker({ bid: 1, ask: 1.1, last: 1.05 }, null, false)?.changedAt, undefined);
});
