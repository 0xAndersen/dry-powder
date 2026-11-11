// The first trade's rules: the default leverage, the close in net terms (keeper fees included, so a loss never
// reads as a win), leverage above 1000x as a Live eligibility with a 24-hour wait, and which way "Sign in" goes.
// Run from frontend/ with: node --test test/first-trade.test.mjs   (Node 22.18+ strips the TypeScript types on import)
import assert from "node:assert/strict";
import test from "node:test";
import {
  ELIGIBILITY_ABOVE,
  ELIGIBILITY_DELAY_SECONDS,
  KNOWLEDGE_CHECK,
  RETRY_WAIT_SECONDS,
  defaultLeverage,
  eligibilityState,
  leverageCeiling,
  passesCheck,
  recordAttempt,
  summarizeClose,
} from "../src/lib/first-trade.ts";
import { browserWalletChosen } from "../src/lib/sign-in-rule.ts";

const usd = (n) => BigInt(Math.round(n * 1e6));
// Simple's presets (lib/simple.ts leverageSteps) for markets up to 1000x, 100x, 5000x and 2x.
const STEPS = { 1000: [2, 10, 100, 500, 1000], 100: [2, 5, 25, 50, 100], 5000: [2, 25, 200, 2000, 5000], 2: [2] };

test("the first trade starts at the lowest preset; later ones at 10x where it is offered", () => {
  assert.equal(defaultLeverage(STEPS[1000], true), 2);
  assert.equal(defaultLeverage(STEPS[100], true), 2);
  assert.equal(defaultLeverage(STEPS[5000], true), 2);
  assert.equal(defaultLeverage(STEPS[2], true), 2);
  assert.equal(defaultLeverage(STEPS[1000], false), 10);
  // Where 10x is not a preset: the second one, as before.
  assert.equal(defaultLeverage(STEPS[100], false), 5);
  assert.equal(defaultLeverage([], true), 1);
});

test("a close is read in net terms: keeper fees count, and the outcome follows the net", () => {
  // The price moved 0.05 in the trader's favour, but trading fees and two keeper orders cost more: a loss.
  const small = summarizeClose({ realised: usd(0.05), fees: usd(0.04), net: usd(0.01) }, { executionFee: usd(0.1), keeperOrders: 2, how: "cashed-out" });
  assert.equal(small.net, usd(-0.19));
  assert.equal(small.outcome, "loss");
  assert.equal(small.priceResult, usd(0.05));
  assert.equal(small.tradingFees, usd(0.04));
  assert.equal(small.keeperFees, usd(0.2));

  const gain = summarizeClose({ realised: usd(9), fees: usd(0.4), net: usd(8.6) }, { executionFee: usd(0.1), keeperOrders: 2, how: "take-profit" });
  assert.equal(gain.net, usd(8.4));
  assert.equal(gain.outcome, "gain");

  const even = summarizeClose({ realised: usd(0.3), fees: usd(0.1), net: usd(0.2) }, { executionFee: usd(0.1), keeperOrders: 2, how: "cashed-out" });
  assert.equal(even.outcome, "even");

  // A liquidation: the margin is gone, plus the open's fee and the keepers' (open and the lost stop escrow).
  const liq = summarizeClose({ realised: usd(-50), fees: usd(0.25), net: usd(-50.25) }, { executionFee: usd(0.1), keeperOrders: 2, how: "liquidated" });
  assert.equal(liq.net, usd(-50.45));
  assert.equal(liq.how, "liquidated");

  // The open fell outside the events: the fees are the exit fee, which realised minus net gives.
  const unknownOpen = summarizeClose({ realised: usd(-3), fees: null, net: usd(-3.1) }, { executionFee: 0n, keeperOrders: 0, how: "stop" });
  assert.equal(unknownOpen.tradingFees, usd(0.1));
});

test("leverage above 1000x in Live is an eligibility: a pass opens it 24 hours later, turning it off is instant", () => {
  const t0 = 1_800_000_000;
  assert.deepEqual(eligibilityState(undefined, t0), { state: "none" });
  const passed = recordAttempt(undefined, true, t0);
  assert.deepEqual(eligibilityState(passed, t0), { state: "pending", opensAt: t0 + ELIGIBILITY_DELAY_SECONDS });
  assert.equal(eligibilityState(passed, t0 + ELIGIBILITY_DELAY_SECONDS - 1).state, "pending");
  assert.deepEqual(eligibilityState(passed, t0 + ELIGIBILITY_DELAY_SECONDS), { state: "eligible", since: t0 + ELIGIBILITY_DELAY_SECONDS });
});

test("two misses in a row wait a day before the next try; a single miss does not", () => {
  const t0 = 1_800_000_000;
  const once = recordAttempt(undefined, false, t0);
  assert.equal(eligibilityState(once, t0 + 60).state, "none");
  const twice = recordAttempt(once, false, t0 + 120);
  assert.deepEqual(eligibilityState(twice, t0 + 180), { state: "retry-later", until: t0 + 120 + RETRY_WAIT_SECONDS });
  assert.equal(eligibilityState(twice, t0 + 120 + RETRY_WAIT_SECONDS).state, "none");
  // A later pass clears the misses.
  const pass = recordAttempt(twice, true, t0 + 120 + RETRY_WAIT_SECONDS);
  assert.deepEqual(pass.failures, []);
});

test("the leverage ceiling: market, own cap, and 1000x in Live until eligible; Practice keeps everything open", () => {
  assert.equal(leverageCeiling({ live: false, marketMax: 5000, personalCap: null, eligible: false }), 5000);
  assert.equal(leverageCeiling({ live: true, marketMax: 5000, personalCap: null, eligible: false }), ELIGIBILITY_ABOVE);
  assert.equal(leverageCeiling({ live: true, marketMax: 5000, personalCap: null, eligible: true }), 5000);
  assert.equal(leverageCeiling({ live: true, marketMax: 5000, personalCap: 250, eligible: false }), 250);
  assert.equal(leverageCeiling({ live: true, marketMax: 100, personalCap: null, eligible: false }), 100);
});

test("the knowledge check passes only with every answer right, and every question has its answer among the options", () => {
  const right = Object.fromEntries(KNOWLEDGE_CHECK.map((q) => [q.id, q.answer]));
  assert.equal(passesCheck(right), true);
  for (const q of KNOWLEDGE_CHECK) {
    assert.ok(q.options.some((o) => o.id === q.answer), `${q.id} has its answer among the options`);
    const wrong = q.options.find((o) => o.id !== q.answer);
    assert.equal(passesCheck({ ...right, [q.id]: wrong.id }), false);
  }
  assert.equal(passesCheck({}), false);
  // The fuse question's numbers match the engine: liquidation at 90% of margin.
  assert.match(KNOWLEDGE_CHECK.find((q) => q.id === "fuse").options.find((o) => o.id === "a").text, /0\.045%/);
});

test("Sign in connects the browser wallet directly only when it is there and the trader's way in", () => {
  assert.equal(browserWalletChosen(false, null, 0), false, "no extension: the sheet");
  assert.equal(browserWalletChosen(false, "browser", 0), false, "the extension was removed: the sheet");
  assert.equal(browserWalletChosen(true, null, 0), true, "an extension and nothing else used here: connect it");
  assert.equal(browserWalletChosen(true, null, 1), false, "a passkey was used here: the sheet, which offers it first");
  assert.equal(browserWalletChosen(true, "passkey", 0), false);
  assert.equal(browserWalletChosen(true, "device", 0), false);
  assert.equal(browserWalletChosen(true, "browser", 3), true, "picked the browser wallet last time, passkeys or not");
});
