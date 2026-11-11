// The vault cap as the engine measures it (exposure: notional, or margin times the profit cap where that is less).
// Run from frontend/ with: node --test test/vault-cap.test.mjs
import assert from "node:assert/strict";
import test from "node:test";
import { addedExposure, sideExposure } from "../src/lib/math.ts";

const usd = (n) => BigInt(Math.round(n * 1e6));

test("a low-leverage side counts at its notional", () => {
  assert.equal(sideExposure(usd(1_000), usd(500), 10n), usd(1_000));
});

test("a high-leverage side counts at its capped profit, not its notional", () => {
  // 50 at 1000x: 50,000 of notional, but it can win at most 10 x 50 = 500.
  assert.equal(sideExposure(usd(50_000), usd(50), 10n), usd(500));
});

test("an open adds only the change in its side's exposure", () => {
  assert.equal(addedExposure(0n, 0n, usd(50_000), usd(50), 10n), usd(500));
  // A side already capped by margin grows by the new margin's capped profit.
  assert.equal(addedExposure(usd(1_000_000), usd(1_000), usd(50_000), usd(50), 10n), usd(500));
  // A low-leverage side grows by the new notional.
  assert.equal(addedExposure(usd(1_000), usd(500), usd(200), usd(100), 10n), usd(200));
});
