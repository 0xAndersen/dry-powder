// Framing and the widget's clickjacking guard (src/lib/framing.ts).
// Run from frontend/ with: node --test test/framing.test.mjs
import assert from "node:assert/strict";
import test from "node:test";
import { CONFIRM_DELAY_MS, confirmVerdict, framing } from "../src/lib/framing.ts";

test("a page that is its own top is not framed", () => {
  const win = { location: { origin: "https://app.example" } };
  win.top = win;
  win.self = win;
  assert.equal(framing(win), "top");
  assert.equal(framing(undefined), "top");
});

test("a frame of the same site reads the top's origin", () => {
  const top = { location: { origin: "https://app.example" } };
  const win = { top, self: {}, location: { origin: "https://app.example" } };
  assert.equal(framing(win), "same-origin");
});

test("a frame of another site is cross-origin, whether the top's location throws or differs", () => {
  const throwing = {
    get location() {
      throw new Error("SecurityError: Blocked a frame from accessing a cross-origin frame");
    },
  };
  assert.equal(framing({ top: throwing, self: {}, location: { origin: "https://app.example" } }), "cross-origin");
  assert.equal(framing({ top: { location: { origin: "https://evil.example" } }, self: {}, location: { origin: "https://app.example" } }), "cross-origin");
  assert.equal(framing({ top: null, self: {}, location: { origin: "https://app.example" } }), "cross-origin");
});

test("the confirm arms only after the pause and a movement, and never while covered", () => {
  const shownAt = 1_000;
  const early = shownAt + CONFIRM_DELAY_MS - 1;
  const late = shownAt + CONFIRM_DELAY_MS;
  assert.deepEqual(confirmVerdict({ shownAt, now: early, moved: true, visible: true }), { ready: false, reason: "wait" });
  assert.deepEqual(confirmVerdict({ shownAt, now: late, moved: false, visible: true }), { ready: false, reason: "move" });
  assert.deepEqual(confirmVerdict({ shownAt, now: late, moved: true, visible: true }), { ready: true });
  // A browser that cannot judge visibility relies on the pause and the movement.
  assert.deepEqual(confirmVerdict({ shownAt, now: late, moved: true, visible: null }), { ready: true });
  // Covered, faded or transformed: never, however long and however much the pointer moves.
  assert.deepEqual(confirmVerdict({ shownAt, now: late + 60_000, moved: true, visible: false }), { ready: false, reason: "covered" });
});

test("visibility tracking is IntersectionObserver v2's isVisible, and nothing else", async () => {
  const { tracksVisibility } = await import("../src/lib/framing.ts");
  class V2 {}
  Object.defineProperty(V2.prototype, "isVisible", { get: () => true, configurable: true });
  class V1 {}
  assert.equal(tracksVisibility({ IntersectionObserverEntry: V2 }), true);
  assert.equal(tracksVisibility({ IntersectionObserverEntry: V1 }), false);
  assert.equal(tracksVisibility({}), false);
});
