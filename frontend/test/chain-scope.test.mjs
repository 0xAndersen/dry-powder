// Stores scoped by chain since Practice and Live: the trade-from choice, referral dismissals and CCTP transfers.
// Records from before the split count for Practice (the only chain then) and never for Live.
// Run from frontend/ with: node --test test/chain-scope.test.mjs   (Node 22.18+ strips the TypeScript types on import)
import assert from "node:assert/strict";
import test from "node:test";
import { dismissReferral, referralDismissed, tradeFromFor, tradeFromKey, transfersTo } from "../src/lib/chain-scope.ts";

const OWNER = "0x00000000000000000000000000000000000000Ab";
const PRACTICE = 5042002;
const LIVE = 5042;

test("trade-from is per chain and owner; an owner-only entry from before counts for Practice only", () => {
  assert.equal(tradeFromKey(PRACTICE, OWNER), `${PRACTICE}:${OWNER.toLowerCase()}`);
  const legacy = { [OWNER.toLowerCase()]: "wallet" };
  assert.equal(tradeFromFor(legacy, PRACTICE, OWNER, true), "wallet");
  assert.equal(tradeFromFor(legacy, LIVE, OWNER, false), undefined);
  const scoped = { ...legacy, [tradeFromKey(PRACTICE, OWNER)]: "account", [tradeFromKey(LIVE, OWNER)]: "wallet" };
  assert.equal(tradeFromFor(scoped, PRACTICE, OWNER, true), "account", "the scoped entry wins over the legacy one");
  assert.equal(tradeFromFor(scoped, LIVE, OWNER, false), "wallet");
});

test("Not now on a referral is per chain; the old flag counts for Practice only", () => {
  const stored = { referrer: OWNER, at: 1 };
  assert.equal(referralDismissed(stored, PRACTICE, true), false);
  const practiceOnly = dismissReferral(stored, PRACTICE);
  assert.deepEqual(practiceOnly.dismissedOn, [PRACTICE]);
  assert.equal(referralDismissed(practiceOnly, PRACTICE, true), true);
  assert.equal(referralDismissed(practiceOnly, LIVE, false), false, "still offered in Live");
  assert.deepEqual(dismissReferral(practiceOnly, PRACTICE).dismissedOn, [PRACTICE], "no duplicates");
  const old = { ...stored, dismissed: true };
  assert.equal(referralDismissed(old, PRACTICE, true), true);
  assert.equal(referralDismissed(old, LIVE, false), false);
});

test("CCTP transfers are listed on the chain they go to; ones without a destination went to Arc Testnet", () => {
  const list = [{ burnTx: "0x1" }, { burnTx: "0x2", destChainId: PRACTICE }, { burnTx: "0x3", destChainId: LIVE }];
  assert.deepEqual(transfersTo(list, PRACTICE, true).map((t) => t.burnTx), ["0x1", "0x2"]);
  assert.deepEqual(transfersTo(list, LIVE, false).map((t) => t.burnTx), ["0x3"]);
});
