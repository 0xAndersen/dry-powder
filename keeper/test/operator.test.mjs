import assert from "node:assert/strict";
import { test } from "node:test";
import { fillsAtMid, gapsBracket, inHold, isExpired, isLiquidatable, triggered } from "../src/operator.mjs";
import { FEEDS, quoteToPrice } from "../src/feeds.mjs";

const px = (bid, ask) => ({ bid: BigInt(bid), ask: BigInt(ask), mid: BigInt((bid + ask) / 2) });

test("trigger conditions mirror PerpEngine", () => {
  // LimitOpen: long fills at or below the trigger on the ask, short at or above on the bid.
  assert.equal(triggered(0, true, 100n, px(98, 100)), true);
  assert.equal(triggered(0, true, 99n, px(98, 100)), false);
  assert.equal(triggered(0, false, 98n, px(98, 100)), true);
  // TakeProfit on the mid.
  assert.equal(triggered(1, true, 99n, px(98, 100)), true);
  assert.equal(triggered(1, false, 99n, px(98, 100)), true);
  assert.equal(triggered(1, true, 100n, px(98, 100)), false);
  // StopLoss on the mid.
  assert.equal(triggered(2, true, 99n, px(98, 100)), true);
  assert.equal(triggered(2, false, 100n, px(98, 100)), false);
  // Close: 0 means any price; otherwise the worst acceptable price.
  assert.equal(triggered(3, true, 0n, px(98, 100)), true);
  assert.equal(triggered(3, true, 99n, px(98, 100)), false);
  assert.equal(triggered(3, false, 101n, px(98, 100)), true);
  // StopOpen (v3.1): a long breaks out once the ask is at or above the trigger, a short once the bid is at or below.
  assert.equal(triggered(4, true, 100n, px(98, 100)), true);
  assert.equal(triggered(4, true, 101n, px(98, 100)), false);
  assert.equal(triggered(4, false, 98n, px(98, 100)), true);
  assert.equal(triggered(4, false, 97n, px(98, 100)), false);
});

test("an open order that would fill through its own bracket is left resting", () => {
  const order = (isLong, takeProfit, stopLoss) => ({ isLong, takeProfit: BigInt(takeProfit), stopLoss: BigInt(stopLoss) });
  assert.equal(gapsBracket(order(true, 0, 0), px(98, 100)), false);
  assert.equal(gapsBracket(order(true, 105, 95), px(98, 100)), false);
  assert.equal(gapsBracket(order(true, 100, 0), px(98, 100)), true, "long fills at the ask, on its take-profit");
  assert.equal(gapsBracket(order(true, 0, 100), px(98, 100)), true, "long fills at or under its stop");
  assert.equal(gapsBracket(order(false, 95, 105), px(98, 100)), false);
  assert.equal(gapsBracket(order(false, 98, 0), px(98, 100)), true, "short fills at the bid, on its take-profit");
  assert.equal(gapsBracket(order(false, 0, 97), px(98, 100)), true, "short fills at or above its stop");
});

test("Upside (Turbo) markets fill opens and closes at the mid; triggers already used it", () => {
  const p = px(98, 102); // mid 100
  // A long limit at 100 fills at the mid, not at the ask of 102.
  assert.equal(triggered(0, true, 100n, p), false);
  assert.equal(triggered(0, true, 100n, p, true), true);
  assert.equal(triggered(0, false, 100n, p, true), true);
  assert.equal(triggered(0, false, 101n, p, true), false);
  // A stop-entry breaks out on the mid.
  assert.equal(triggered(4, true, 100n, p, true), true);
  assert.equal(triggered(4, true, 101n, p, true), false);
  // A close with a bound compares the mid.
  assert.equal(triggered(3, true, 100n, p), false);
  assert.equal(triggered(3, true, 100n, p, true), true);
  assert.equal(triggered(3, false, 100n, p, true), true);
  // Take-profit and stop-loss: the mid either way.
  assert.equal(triggered(1, true, 100n, p, true), triggered(1, true, 100n, p));
  assert.equal(triggered(2, false, 100n, p, true), triggered(2, false, 100n, p));
  // Brackets are checked against the mid fill.
  const order = { isLong: true, takeProfit: 101n, stopLoss: 0n };
  assert.equal(gapsBracket(order, p), true, "at the ask of 102 the take-profit at 101 is already through");
  assert.equal(gapsBracket(order, p, true), false, "at the mid of 100 it is not");
  assert.equal(fillsAtMid({ market: { feeMode: 1 } }), true);
  assert.equal(fillsAtMid({ market: { feeMode: 0 } }), false);
  assert.equal(fillsAtMid({ market: {} }), false, "a v3.1 lens has no fee mode");
});

test("orders expire after their expiry, never with none", () => {
  assert.equal(isExpired({ expiresAt: 0n }, 2_000_000_000), false);
  assert.equal(isExpired({}, 2_000_000_000), false, "a v3.1 order has no expiry");
  assert.equal(isExpired({ expiresAt: 1_000n }, 1_000), false, "it may still execute in its last second");
  assert.equal(isExpired({ expiresAt: 1_000n }, 1_001), true);
});

test("liquidation price semantics match the lens", () => {
  assert.equal(isLiquidatable(true, 0n, 1n), false, "long with lp 0 can never be liquidated");
  assert.equal(isLiquidatable(false, 0n, 1n), true, "short with lp 0 always is");
  assert.equal(isLiquidatable(true, 90n, 91n), false);
  assert.equal(isLiquidatable(true, 90n, 90n), true);
  assert.equal(isLiquidatable(false, 110n, 110n), true);
  assert.equal(isLiquidatable(false, 110n, 109n), false);
});

test("v3.3: the lens prices liquidation at the band's threshold; exits wait out the minimum hold", () => {
  // 5000x long at 100,000 on 10 of margin, in the 80% band: the lens says 99,984 (90% would be 99,982).
  const e18 = 10n ** 18n;
  assert.equal(isLiquidatable(true, 99_984n * e18, 99_985n * e18), false);
  assert.equal(isLiquidatable(true, 99_984n * e18, 99_984n * e18), true);
  // Held 10 s from openedAt 1,000: a close waits through 1,009 and goes from 1,010.
  assert.equal(inHold({ holdUntil: 1_010n }, 1_009), true);
  assert.equal(inHold({ holdUntil: 1_010n }, 1_010), false);
  assert.equal(inHold({}, 5), false, "a lens from before v3.3 has no hold");
});

test("quote to oracle price: mid, conf = max(half spread, 1 bp)", () => {
  const btc = FEEDS[0];
  const { price, conf } = quoteToPrice(btc, 100_000, 100_002);
  assert.equal(price, 100_001n * 10n ** 8n);
  assert.equal(conf, BigInt(Math.ceil(10.0001 * 1e8)));
  const eur = FEEDS.find((f) => f.key === "EUR");
  const q = quoteToPrice(eur, 1.1, 1.1);
  assert.equal(q.price, 110_000n);
  assert.equal(q.conf, 11n);
});

test("gas headroom: a quarter more plus room for fresh storage slots", async () => {
  const { withHeadroom } = await import("../src/operator.mjs");
  assert.equal(withHeadroom(400_000n), 550_000n);
  assert.ok(withHeadroom(21_000n) > 21_000n * 2n);
});

test("a trailing stop moves only by a meaningful step", async () => {
  const { trailStepTooSmall } = await import("../src/operator.mjs");
  const E = 10n ** 18n;
  assert.equal(trailStepTooSmall(100_000n * E, 100_050n * E, 10), true, "0.05% is not worth a transaction");
  assert.equal(trailStepTooSmall(100_000n * E, 100_100n * E, 10), false, "0.1% is");
  assert.equal(trailStepTooSmall(100_000n * E, 99_800n * E, 10), false, "either direction (shorts trail down)");
});

test("strategies: which ones the keeper asks due() about", async () => {
  const { strategyCandidate } = await import("../src/operator.mjs");
  const state = (o = {}) => ({ status: 1, todo: false, pendingOrder: 0n, actAt: 0n, nextAt: 100n, blockedAt: 0n, ...o });
  const trend = (o = {}) => ({ account: "0xA", marketId: "0xM", config: { kind: 0 }, state: state(o) });
  const none = new Map();
  assert.equal(strategyCandidate(trend(), 99n, none), false, "before its next sample");
  assert.equal(strategyCandidate(trend(), 100n, none), true, "a trend samples every interval");
  assert.equal(strategyCandidate(trend({ status: 2 }), 100n, none), false, "paused");
  assert.equal(strategyCandidate(trend({ pendingOrder: 7n }), 50n, none), true, "its order may have settled");
  assert.equal(strategyCandidate(trend({ todo: true, actAt: 60n }), 50n, none), false, "backing off after a refusal");
  assert.equal(strategyCandidate(trend({ todo: true, actAt: 60n }), 60n, none), true, "a step left to take");
});

test("strategies: an idle copy is not poked, a copy off its leader is", async () => {
  const { copyOff, strategyCandidate } = await import("../src/operator.mjs");
  const copy = (o = {}, c = {}) => ({
    account: "0xF",
    marketId: "0xM",
    config: { kind: 2, leader: "0xL", ratioBps: 5_000, maxSize: 6_000n, allowShort: true, ...c },
    state: { status: 1, todo: false, pendingOrder: 0n, actAt: 0n, nextAt: 0n, blockedAt: 0n, ...o },
  });
  const pos = (isLong, size, openedAt = 1n) => ({ isLong, size: BigInt(size), openedAt });
  const book = (lead, mine) => new Map([...(lead ? [["0xl0xm", lead]] : []), ...(mine ? [["0xf0xm", mine]] : [])]);
  assert.equal(copyOff(copy(), book(null, null)), false, "both flat");
  assert.equal(strategyCandidate(copy(), 10n, book(null, null)), false, "an idle copy costs nothing");
  assert.equal(copyOff(copy(), book(pos(true, 8_000), null)), true, "the leader opened");
  assert.equal(copyOff(copy(), book(pos(true, 8_000), pos(true, 4_000))), false, "half of it, held");
  assert.equal(copyOff(copy(), book(pos(true, 8_800), pos(true, 4_000))), false, "10% off is close enough");
  assert.equal(copyOff(copy(), book(pos(true, 9_000), pos(true, 4_000))), true, "12.5% off is not");
  assert.equal(copyOff(copy(), book(pos(true, 20_000), pos(true, 6_000))), false, "capped at maxSize");
  assert.equal(copyOff(copy(), book(pos(false, 8_000), pos(true, 4_000))), true, "the leader flipped");
  assert.equal(copyOff(copy(), book(null, pos(true, 4_000))), true, "the leader closed");
  assert.equal(copyOff(copy({}, { allowShort: false }), book(pos(false, 8_000), null)), false, "long only: shorts ignored");
  assert.equal(copyOff(copy({ blockedAt: 5n }), book(pos(true, 8_000, 5n), null)), false, "sitting out that trade");
  assert.equal(copyOff(copy({ blockedAt: 5n }), book(pos(true, 8_000, 9n), null)), true, "the leader's next trade");
  assert.equal(copyOff(copy({ blockedAt: 5n }), book(null, null)), true, "the block clears once the leader is out");
});
