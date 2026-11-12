// A market order's trigger pulled inside a close take-profit (src/lib/brackets.ts), which the engine requires beyond
// the trigger. Run from frontend/ with: node --test test/brackets.test.mjs
import assert from "node:assert/strict";
import test from "node:test";
import { triggerInsideTarget } from "../src/lib/brackets.ts";

const E18 = 10n ** 18n;
const at = (bpFromMid) => 100_000n * E18 + (100_000n * E18 * BigInt(Math.round(bpFromMid * 100))) / 1_000_000n; // mid 100,000

test("without a take-profit, or with one beyond the slippage bound, the trigger stays as it is", () => {
  assert.equal(triggerInsideTarget(at(30), true, 0n), at(30));
  assert.equal(triggerInsideTarget(at(30), true, at(50)), at(30));
  assert.equal(triggerInsideTarget(at(-30), false, at(-50)), at(-30));
});

test("a long's trigger moves just below a take-profit inside the bound; a short's just above", () => {
  const longTrigger = triggerInsideTarget(at(30), true, at(10)); // +100% at 1000x is a 10 bp move
  assert.ok(longTrigger < at(10) && longTrigger > at(9.9), `long trigger ${longTrigger}`);
  const shortTrigger = triggerInsideTarget(at(-30), false, at(-10));
  assert.ok(shortTrigger > at(-10) && shortTrigger < at(-9.9), `short trigger ${shortTrigger}`);
});

test("the engine's rule then holds: take-profit strictly beyond the trigger, and the trigger still at or past the mid", () => {
  for (const tp of [2.5, 5, 10, 20]) {
    const t = triggerInsideTarget(at(30), true, at(tp));
    assert.ok(at(tp) > t && t >= at(0));
    const s = triggerInsideTarget(at(-30), false, at(-tp));
    assert.ok(at(-tp) < s && s <= at(0));
  }
});
