// The push relay's daily budget (liquidation risk first, then fills and closes, then the weekly review) and the
// opt-in Monday review reminder, the same rules as the app's frontend/src/lib/retention-notify.ts.
import assert from "node:assert/strict";
import { createECDH, randomBytes } from "node:crypto";
import { test } from "node:test";
import {
  PUSH_DAILY_CAP,
  REVIEW_DEFAULT_AT,
  createPushApi,
  createStore,
  createWatcher,
  isoWeekKey,
  reviewDelayMinutes,
  reviewDue,
  reviewMessage,
  takeSlot,
  validateReview,
  validateSubscription,
  weekStartMs,
} from "../src/push.mjs";

const ALICE = "0x1111111111111111111111111111111111111111";
const E18 = 10n ** 18n;
const H = 3_600_000;
const D = 24 * H;
const at = (y, m, d, hh = 0, mm = 0) => Date.UTC(y, m - 1, d, hh, mm);
// Monday 9 November 2026.
const MONDAY = at(2026, 11, 9);

function subscription(endpoint = `https://fcm.googleapis.com/fcm/send/${randomBytes(4).toString("hex")}`) {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  return { endpoint, keys: { p256dh: ecdh.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") } };
}

test("weeks: Monday 00:00 UTC and ISO keys, as the app writes them", () => {
  assert.equal(weekStartMs(at(2026, 11, 11, 15)), MONDAY);
  assert.equal(weekStartMs(MONDAY), MONDAY);
  assert.equal(isoWeekKey(MONDAY), "2026-W46");
  assert.equal(isoWeekKey(at(2026, 12, 31)), "2026-W53");
  assert.equal(isoWeekKey(at(2027, 1, 4)), "2027-W01");
  assert.equal(isoWeekKey(at(2027, 1, 3, 23)), "2026-W53");
});

test("the budget: liquidations always go and count; fills and closes up to the cap; the review leaves a slot", () => {
  const sub = {};
  const now = MONDAY + 10 * H;
  assert.equal(takeSlot(sub, "liquidation", now), true);
  for (let i = 1; i < PUSH_DAILY_CAP - 1; i++) assert.equal(takeSlot(sub, i % 2 ? "fill" : "close", now), true);
  assert.equal(sub.budget.sent, PUSH_DAILY_CAP - 1);
  assert.equal(takeSlot(sub, "review", now), false, "the review keeps the last slot for the trader's own fills");
  assert.equal(takeSlot(sub, "fill", now), true);
  assert.equal(takeSlot(sub, "close", now), false);
  assert.equal(takeSlot(sub, "liquidation", now), true, "never held");
  assert.deepEqual(sub.budget, { day: "2026-11-09", sent: PUSH_DAILY_CAP + 1, held: 2 });
  assert.equal(takeSlot(sub, "fill", now + D), true, "a new UTC day, a new budget");
  assert.equal(sub.budget.sent, 1);
});

test("the review reminder: once a week at the subscriber's minute, only after a week with trades, never stale", () => {
  const sub = { review: { on: true, at: REVIEW_DEFAULT_AT }, lastTradeAt: MONDAY - 2 * D };
  assert.equal(reviewDue({ ...sub, review: { on: false, at: 540 } }, MONDAY + 10 * H), null, "off");
  assert.equal(reviewDue(sub, MONDAY + 8 * H), null, "before 09:00 the latest due time is last Monday's, long stale");
  const due = reviewDue(sub, MONDAY + 9 * H + 60_000);
  assert.equal(due, MONDAY + 9 * H);
  assert.equal(reviewDue({ ...sub, lastReviewDue: due }, MONDAY + 10 * H), null, "sent already");
  assert.equal(reviewDue(sub, MONDAY + 22 * H), null, "more than 12 hours late: skipped");
  assert.equal(reviewDue({ ...sub, lastTradeAt: MONDAY - 9 * D }, MONDAY + 10 * H), null, "no trades last week");
  assert.equal(reviewDue({ ...sub, lastTradeAt: undefined }, MONDAY + 10 * H), null);
  // New York: Monday 09:00 local is 14:00 UTC.
  assert.equal(reviewDue({ ...sub, review: { on: true, at: 14 * 60 } }, MONDAY + 15 * H), MONDAY + 14 * H);
  // Auckland: Monday 09:00 local is Sunday 20:00 UTC, before the week ends, so it waits for Monday 00:00 UTC.
  const auckland = { ...sub, review: { on: true, at: 7 * 24 * 60 - 4 * 60 }, lastTradeAt: MONDAY - D };
  assert.equal(reviewDelayMinutes(auckland.review.at), 0);
  assert.equal(reviewDue(auckland, MONDAY - 3 * H), null, "the week has not ended yet");
  assert.equal(reviewDue(auckland, MONDAY + H), MONDAY);
  assert.equal(reviewMessage(MONDAY + 9 * H).tag, "review-2026-W45", "about the week that just ended");
  assert.equal(reviewMessage(MONDAY).tag, "review-2026-W45", "the same week, so app and push never both show");
  assert.equal(reviewMessage(MONDAY).url, "review/");
});

test("POST /review bodies are checked", () => {
  assert.deepEqual(validateReview({ endpoint: "https://x/y", on: true }), { endpoint: "https://x/y", review: { on: true, at: REVIEW_DEFAULT_AT } });
  assert.deepEqual(validateReview({ endpoint: "https://x/y", on: false, at: 0 }).review, { on: false, at: 0 });
  assert.throws(() => validateReview({ endpoint: "https://x/y", on: "yes" }), /on: true or false/);
  assert.throws(() => validateReview({ endpoint: "https://x/y", on: true, at: 10_080 }), /minute of the UTC week/);
  assert.throws(() => validateReview({ on: true }), /endpoint/);
});

test("subscribing again keeps the reminder, today's budget and the last trade seen", () => {
  const store = createStore(null);
  const sub = subscription();
  store.upsert(validateSubscription({ subscription: sub, accounts: [ALICE] }));
  assert.equal(store.setReview("https://nowhere", { on: true, at: 1 }), null);
  assert.deepEqual(store.setReview(sub.endpoint, { on: true, at: 600 }), { on: true, at: 600 });
  const record = store.get(sub.endpoint);
  record.lastTradeAt = 5;
  takeSlot(record, "fill", MONDAY);
  store.upsert(validateSubscription({ subscription: sub, accounts: [ALICE], topics: ["liquidation"] }));
  const again = store.get(sub.endpoint);
  assert.deepEqual(again.review, { on: true, at: 600 });
  assert.equal(again.lastTradeAt, 5);
  assert.equal(again.budget.sent, 1);
  assert.deepEqual(again.topics, ["liquidation"]);
});

test("the watcher sends liquidation risk first, holds what is over the budget, and sends Monday's review after a week with trades", async () => {
  const store = createStore(null);
  const sub = subscription();
  store.upsert(validateSubscription({ subscription: sub, accounts: [ALICE], topics: ["liquidation", "fill", "close"] }));
  store.setReview(sub.endpoint, { on: true, at: REVIEW_DEFAULT_AT });
  const id = `0x${"01".repeat(32)}`;
  let mark = 100n * E18;
  let events = [];
  const position = { key: "0xk", liquidationPrice: String(90n * E18), position: { priceId: id, isLong: true, entryPrice: String(100n * E18), margin: "1", size: "10" } };
  const chain = {
    markets: async () => new Map([[id, { symbol: "BTC-USD", hasPrice: true, mid: mark }]]),
    positions: async () => [position],
    events: async () => events.splice(0),
  };
  let now = MONDAY - 3 * D + 12 * H; // a Friday
  const sent = [];
  const watcher = createWatcher({ chain, store, clock: () => now, deliver: async (_sub, msg) => (sent.push(msg.topic), true) });
  await watcher.tick();
  // Ten fills arrive in the same tick as a liquidation warning.
  events = Array.from({ length: 10 }, (_, i) => ({ id: `1:${i}`, name: "PositionIncreased", symbol: "BTC-USD", trader: ALICE, args: { key: "0xk", isLong: true, addedSize: "1", price: String(95n * E18), newSize: "11", newMargin: "1" } }));
  mark = 94n * E18;
  const n = await watcher.tick();
  assert.equal(sent[0], "liquidation", "the warning goes first");
  assert.equal(n, PUSH_DAILY_CAP);
  assert.equal(sent.length, PUSH_DAILY_CAP);
  assert.equal(watcher.counters.held, 10 + 1 - PUSH_DAILY_CAP);

  // A trade closes on Saturday; on Monday at 09:00 UTC the review goes out once.
  now = MONDAY - 2 * D;
  events = [{ id: "2:0", name: "PositionClosed", symbol: "BTC-USD", trader: ALICE, args: { key: "0xk", exitPrice: String(95n * E18), pnl: "0", fee: "0", payout: "1" } }];
  await watcher.tick();
  sent.length = 0;
  now = MONDAY + 9 * H + 5_000;
  await watcher.tick();
  assert.deepEqual(sent, ["review"]);
  await watcher.tick();
  assert.deepEqual(sent, ["review"], "once a week");
  assert.equal(watcher.counters.reviews, 1);
});

test("the API: POST /review for a known subscription, 404 otherwise, 405 for other methods", async () => {
  const store = createStore(null);
  const sub = subscription();
  store.upsert(validateSubscription({ subscription: sub, accounts: [ALICE] }));
  const api = createPushApi({ store, vapidPublicKey: "BPUB" });
  await new Promise((r) => api.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${api.address().port}/review`;
  const post = (body) => fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  try {
    const ok = await post({ endpoint: sub.endpoint, on: true, at: 840 });
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { ok: true, review: { on: true, at: 840 } });
    assert.deepEqual(store.get(sub.endpoint).review, { on: true, at: 840 });
    assert.equal((await post({ endpoint: "https://fcm.googleapis.com/fcm/send/none", on: true })).status, 404);
    assert.equal((await post({ endpoint: sub.endpoint, on: 1 })).status, 400);
    assert.equal((await fetch(url)).status, 405);
  } finally {
    await new Promise((r) => api.close(r));
  }
});
