// The retention layer's rules: Risk Desk limits (the 24-hour delay on raises, the 48-hour lift), what refuses a new
// position, sessions, stops per trade, the weekly summary, process streaks (freezes and pauses), the notification
// budget, the macro calendar and the Today cues.
// Run from frontend/ with: node --test test/retention.test.mjs   (Node 22.18+ strips the TypeScript types on import)
import assert from "node:assert/strict";
import test from "node:test";
import {
  BREAK_SECONDS,
  DEFAULT_LIMITS,
  LIFT_DELAY,
  RAISE_DELAY,
  cancelLift,
  cancelPending,
  chainBudgetState,
  dayFigures,
  deskBlock,
  effectiveLimit,
  effectiveLimits,
  isLooser,
  isPaused,
  lossUse,
  newDesk,
  pauseEnd,
  reconcile,
  requestLift,
  requestLimit,
  reviveDesk,
  settleDue,
  startBreak,
  startPause,
} from "../src/lib/retention-limits.ts";
import { MAX_STEP, SESSION_GAP, activeBetween, markChecked, tickSession } from "../src/lib/retention-session.ts";
import {
  WEEK,
  computeStreak,
  practisedIn,
  reviewable,
  stopEffectOf,
  stopFacts,
  summarizeWeek,
  weekFromDays,
  weekKey,
  weekStart,
} from "../src/lib/retention-week.ts";
import { PUSH_DAILY_CAP, kindOfTag, localDayKey, reviewDelayMinutes, reviewDueAt, reviewMinuteUtc, reviveBudget, takePush } from "../src/lib/retention-notify.ts";
import { MACRO_EVENTS, easternToUtc, upcomingMacro } from "../src/lib/retention-calendar.ts";
import { alertCues, fundingAprBps, fundingCues, fundingPer8h, isUnusualFunding, positionCues } from "../src/lib/retention-today.ts";

const H = 3_600;
const D = 86_400;
const usd = (n) => BigInt(Math.round(n * 1e6));
const utc = (y, m, d, hh = 0, mm = 0) => Date.UTC(y, m - 1, d, hh, mm) / 1000;
// Wednesday 11 November 2026, 10:00 UTC.
const NOW = utc(2026, 11, 11, 10);

// ─────────────────────────────── Risk Desk limits ───────────────────────────────

test("a new trader's desk starts with limits on; an existing trader's with none", () => {
  const fresh = newDesk("defaults", NOW);
  assert.deepEqual(fresh.applied, DEFAULT_LIMITS);
  assert.equal(fresh.applied.dailyLoss, 100);
  assert.equal(fresh.sessionMinutes, 60);
  const off = newDesk("off", NOW);
  assert.deepEqual(off.applied, { dailyLoss: null, dailyMargin: null, coolOff: null });
  assert.equal(off.sessionMinutes, 0, "the session check comes with the limits");
  const migrated = newDesk("migrated", NOW, { dailyLoss: 250, coolOff: 15 });
  assert.equal(migrated.applied.dailyLoss, 250);
  assert.equal(migrated.applied.coolOff, 15);
  assert.equal(migrated.applied.dailyMargin, null);
});

test("which way is looser: a higher cap, no cap at all, or a shorter cool-off", () => {
  assert.equal(isLooser("dailyLoss", 100, 200), true);
  assert.equal(isLooser("dailyLoss", 100, 50), false);
  assert.equal(isLooser("dailyLoss", 100, null), true);
  assert.equal(isLooser("dailyLoss", null, 100), false);
  assert.equal(isLooser("dailyMargin", 500, 900), true);
  assert.equal(isLooser("coolOff", 60, 15), true);
  assert.equal(isLooser("coolOff", 15, 60), false);
  assert.equal(isLooser("coolOff", 60, null), true);
  assert.equal(isLooser("dailyMargin", 500, 500), false);
});

test("lowering a limit is instant; raising it takes effect 24 hours after the request", () => {
  let desk = newDesk("defaults", NOW);
  const lower = requestLimit(desk, "dailyLoss", 40, NOW);
  assert.equal(lower.effect, "now");
  assert.equal(lower.desk.applied.dailyLoss, 40);
  desk = lower.desk;

  const raise = requestLimit(desk, "dailyLoss", 300, NOW);
  assert.equal(raise.effect, "later");
  assert.equal(raise.effectiveAt, NOW + RAISE_DELAY);
  desk = raise.desk;
  assert.equal(desk.applied.dailyLoss, 40, "the raise has not applied yet");
  assert.equal(effectiveLimit(desk, "dailyLoss", NOW + RAISE_DELAY - 1), 40);
  assert.equal(effectiveLimit(desk, "dailyLoss", NOW + RAISE_DELAY), 300);

  // Settling moves it into the values in force exactly once.
  const early = settleDue(desk, NOW + 60);
  assert.deepEqual(early.changed, []);
  const due = settleDue(desk, NOW + RAISE_DELAY + 5);
  assert.deepEqual(due.changed, ["dailyLoss"]);
  assert.equal(due.desk.applied.dailyLoss, 300);
  assert.equal(due.desk.pending.dailyLoss, undefined);
});

test("removing a limit waits like a raise; asking again restarts the wait; lowering cancels a pending raise", () => {
  let desk = newDesk("defaults", NOW);
  desk = requestLimit(desk, "dailyMargin", null, NOW).desk;
  assert.equal(desk.pending.dailyMargin?.value, null);
  assert.equal(effectiveLimit(desk, "dailyMargin", NOW + RAISE_DELAY - 1), 1_000);
  assert.equal(effectiveLimit(desk, "dailyMargin", NOW + RAISE_DELAY), null);

  desk = requestLimit(desk, "dailyLoss", 200, NOW).desk;
  desk = requestLimit(desk, "dailyLoss", 250, NOW + 10 * H).desk;
  assert.equal(desk.pending.dailyLoss?.effectiveAt, NOW + 10 * H + RAISE_DELAY, "the clock restarts with the new request");

  desk = requestLimit(desk, "dailyLoss", 80, NOW + 11 * H).desk;
  assert.equal(desk.applied.dailyLoss, 80);
  assert.equal(desk.pending.dailyLoss, undefined);

  desk = requestLimit(desk, "dailyLoss", 120, NOW + 12 * H).desk;
  desk = cancelPending(desk, "dailyLoss");
  assert.equal(effectiveLimit(desk, "dailyLoss", NOW + 3 * D), 80);
});

test("the guard: a looser value written elsewhere is rolled back and scheduled; a tighter one is adopted", () => {
  const desk = newDesk("defaults", NOW);
  const looser = reconcile(desk, { dailyLoss: 500, coolOff: 60 }, NOW);
  assert.deepEqual(looser.restore, { dailyLoss: 100 });
  assert.deepEqual(looser.scheduled, ["dailyLoss"]);
  assert.equal(looser.desk.pending.dailyLoss?.value, 500);
  assert.equal(looser.desk.pending.dailyLoss?.effectiveAt, NOW + RAISE_DELAY);

  const removed = reconcile(desk, { dailyLoss: 100, coolOff: null }, NOW);
  assert.deepEqual(removed.restore, { coolOff: 60 }, "switching the cool-off off waits too");

  const tighter = reconcile(desk, { dailyLoss: 30, coolOff: 240 }, NOW);
  assert.deepEqual(tighter.restore, {});
  assert.equal(tighter.desk.applied.dailyLoss, 30);
  assert.equal(tighter.desk.applied.coolOff, 240);

  const same = reconcile(desk, { dailyLoss: 100, coolOff: 60 }, NOW);
  assert.equal(same.desk, desk, "nothing changed, nothing rewritten");
});

test("a pause lifts 48 hours after the lift is asked for, never sooner; a longer pause applies at once", () => {
  let desk = startPause(newDesk("off", NOW), NOW, null);
  assert.equal(isPaused(desk, NOW + 30 * D), true, "open-ended until lifted");
  desk = requestLift(desk, NOW + 2 * H);
  assert.equal(desk.pause.liftAt, NOW + 2 * H + LIFT_DELAY);
  assert.equal(isPaused(desk, NOW + 2 * H + LIFT_DELAY - 1), true);
  assert.equal(isPaused(desk, NOW + 2 * H + LIFT_DELAY), false);
  // Asking twice does not move the lift; cancelling keeps the pause.
  assert.equal(requestLift(desk, NOW + 3 * H).pause.liftAt, NOW + 2 * H + LIFT_DELAY);
  assert.equal(isPaused(cancelLift(desk), NOW + 10 * D), true);

  let day = startPause(newDesk("off", NOW), NOW, D);
  assert.equal(pauseEnd(day.pause), NOW + D);
  day = requestLift(day, NOW + H);
  assert.equal(pauseEnd(day.pause), NOW + D, "a one-day pause ends on its own before a lift could");
  const week = startPause(day, NOW + 2 * H, 7 * D);
  assert.equal(week.pause.until, NOW + 2 * H + 7 * D, "extended at once");
});

test("a break refuses new positions for ten minutes", () => {
  const desk = startBreak(newDesk("off", NOW), NOW);
  const block = deskBlock({ now: NOW + 60, chainNow: NOW + 60, desk, limits: { dailyLoss: null, dailyMargin: null, coolOff: null }, today: null, unrealised: 0n, lastLiquidation: null });
  assert.equal(block?.kind, "break");
  assert.equal(block?.until, NOW + BREAK_SECONDS);
  assert.equal(deskBlock({ now: NOW + BREAK_SECONDS, chainNow: NOW + BREAK_SECONDS, desk, limits: { dailyLoss: null, dailyMargin: null, coolOff: null }, today: null, unrealised: 0n, lastLiquidation: null }), null);
});

const ev = (type, time, extra = {}) => ({ id: `${time}-${extra.logIndex ?? 0}`, block: time, logIndex: 0, tx: extra.tx ?? `0x${time.toString(16)}`, time, type, trader: "0xaa", marketId: "0x01", key: "0xk", ...extra });

test("today's figures: closes and partial closes after fees, open fees, liquidations at their margin, margin put up", () => {
  const day = utc(2026, 11, 11);
  const events = [
    ev("close", day - 60, { pnl: usd(50), fee: usd(1) }), // yesterday: ignored
    ev("open", day + 60, { margin: usd(100), fee: usd(0.5), size: usd(1000), isLong: true, price: 1n }),
    ev("increase", day + 120, { addedMargin: usd(20), fee: usd(0.25) }),
    ev("marginAdded", day + 130, { amount: usd(5) }),
    ev("decrease", day + 200, { pnl: usd(-3), fee: usd(0.1) }),
    ev("close", day + 300, { pnl: usd(-10), fee: usd(0.4) }),
    ev("liquidation", day + 400, { margin: usd(50) }),
  ];
  const f = dayFigures(events, day);
  assert.equal(f.realised, usd(-0.5 - 0.25 - 3.1 - 10.4 - 50));
  assert.equal(f.margin, usd(125));
  assert.equal(f.trades, 2);
  assert.equal(f.liquidations, 1);
});

test("what refuses a new position, in order: pause, break, daily loss (open positions included), cool-off, budget", () => {
  const base = { now: NOW, chainNow: NOW, desk: newDesk("defaults", NOW), limits: { dailyLoss: 100, dailyMargin: 1_000, coolOff: 60 }, unrealised: 0n, lastLiquidation: null };
  const today = { realised: usd(-60), margin: usd(200), trades: 2, liquidations: 0 };
  assert.equal(deskBlock({ ...base, today }), null);
  // Open positions count: 60 lost on closed trades and 40 down on an open one reaches the 100 limit.
  const loss = deskBlock({ ...base, today, unrealised: usd(-40) });
  assert.equal(loss?.kind, "dailyLoss");
  assert.equal(loss?.used, usd(100));
  assert.equal(loss?.limit, usd(100));
  assert.equal(loss?.until, utc(2026, 11, 12), "until 00:00 UTC");
  // A position in profit offsets: the limit measures the day's whole result.
  assert.equal(deskBlock({ ...base, today: { ...today, realised: usd(-120) }, unrealised: usd(30) }), null);
  const cool = deskBlock({ ...base, today, lastLiquidation: NOW - 10 * 60 });
  assert.equal(cool?.kind, "coolOff");
  assert.equal(cool?.until, NOW + 50 * 60);
  const budget = deskBlock({ ...base, today: { ...today, margin: usd(1_000) } });
  assert.equal(budget?.kind, "dailyMargin");
  const paused = deskBlock({ ...base, desk: startPause(base.desk, NOW - 60, null), today, unrealised: usd(-500) });
  assert.equal(paused?.kind, "pause");
  assert.equal(paused?.until, null);
  // History still loading: no figures, no loss block (and no false alarm).
  assert.equal(deskBlock({ ...base, today: null }), null);
});

test("loss limit use and the on-chain budget check", () => {
  assert.equal(lossUse(100, { realised: usd(-25), margin: 0n, trades: 1, liquidations: 0 }, usd(-25)), 0.5);
  assert.equal(lossUse(100, { realised: usd(10), margin: 0n, trades: 1, liquidations: 0 }, 0n), 0);
  assert.equal(lossUse(null, null, 0n), null);
  assert.equal(chainBudgetState(500, usd(500)), "match");
  assert.equal(chainBudgetState(500, 0n), "apply", "no budget on-chain yet");
  assert.equal(chainBudgetState(500, usd(800)), "apply", "the desk was lowered, or a raise came due");
  assert.equal(chainBudgetState(500, usd(300)), "chain-tighter", "never loosened from here");
  assert.equal(chainBudgetState(null, usd(300)), "chain-tighter");
  assert.equal(chainBudgetState(null, 0n), "match", "no budget on the desk and none on-chain");
  assert.equal(chainBudgetState(500, null), "unknown");
});

test("a stored desk is revived defensively", () => {
  assert.equal(reviveDesk(null), null);
  assert.equal(reviveDesk({ v: 2 }), null);
  const desk = reviveDesk({ v: 1, origin: "defaults", applied: { dailyLoss: "75", dailyMargin: -5, coolOff: 60.5 }, pending: { dailyLoss: { value: 90, requestedAt: 1, effectiveAt: 2 } }, sessionMinutes: 0.25, pause: { since: 5, until: null, liftAt: null } });
  assert.equal(desk.applied.dailyLoss, 75);
  assert.equal(desk.applied.dailyMargin, null);
  assert.equal(desk.applied.coolOff, 60.5);
  assert.equal(desk.sessionMinutes, 0.25, "a shortened session check is honoured");
  assert.deepEqual(desk.pause, { since: 5, until: null, liftAt: null });
  assert.equal(effectiveLimits(desk, 10).dailyLoss, 90);
});

// ─────────────────────────────── Sessions ───────────────────────────────

test("a session starts with active trading, counts only active time, and checks in every interval", () => {
  const tick = (state, now, over = {}) => tickSession(state, { now, visible: true, hasPositions: true, lastTradeAt: NOW, interval: 60 * 60, ...over });
  let step = tick(null, NOW);
  assert.ok(step.state);
  assert.equal(step.state.active, 0);
  let state = step.state;
  for (let t = NOW + 30; t <= NOW + 3_600; t += 30) {
    step = tick(state, t);
    state = step.state;
    if (t < NOW + 3_600) assert.equal(step.due, false);
  }
  assert.equal(step.due, true, "60 minutes of active trading");
  state = markChecked(state);
  assert.equal(tick(state, NOW + 3_630).due, false);

  // Hidden: nothing counts; a laptop that slept adds at most MAX_STEP.
  const hidden = tick(state, NOW + 3_700, { visible: false });
  assert.equal(hidden.state.active, state.active);
  const woke = tick(state, NOW + 3_600 + 20 * 60);
  assert.equal(woke.state.active, state.active + MAX_STEP);
});

test("a session ends after half an hour without trading or positions, and is recorded", () => {
  let step = tickSession(null, { now: NOW, visible: true, hasPositions: false, lastTradeAt: NOW, interval: 3_600 });
  step = tickSession(step.state, { now: NOW + 60, visible: true, hasPositions: false, lastTradeAt: NOW, interval: 3_600 });
  const idle = NOW + 60 + SESSION_GAP + 1;
  const end = tickSession(step.state, { now: idle, visible: true, hasPositions: false, lastTradeAt: NOW, interval: 3_600 });
  assert.equal(end.state, null);
  assert.deepEqual(end.ended, { start: NOW, end: NOW + 60, active: 60 });
  assert.equal(activeBetween([end.ended, { start: NOW - WEEK, end: NOW - WEEK + 100, active: 100 }], weekStart(NOW), weekStart(NOW) + WEEK), 60);
  // No position and no recent trade: nothing starts.
  assert.equal(tickSession(null, { now: NOW, visible: true, hasPositions: false, lastTradeAt: NOW - SESSION_GAP - 5, interval: 3_600 }).state, null);
  // Started by a trade a moment ago: the session starts at the trade, so its fees count in the session's result.
  assert.equal(tickSession(null, { now: NOW, visible: true, hasPositions: true, lastTradeAt: NOW - 8, interval: 3_600 }).state.start, NOW - 8);
  assert.equal(tickSession(null, { now: NOW, visible: true, hasPositions: true, lastTradeAt: null, interval: 3_600 }).state.start, NOW);
});

// ─────────────────────────────── Weeks and stops ───────────────────────────────

test("weeks start on Monday 00:00 UTC and carry ISO week keys", () => {
  assert.equal(weekStart(NOW), utc(2026, 11, 9));
  assert.equal(weekStart(utc(2026, 11, 9)), utc(2026, 11, 9));
  assert.equal(weekStart(utc(2026, 11, 8, 23, 59)), utc(2026, 11, 2));
  assert.equal(weekKey(utc(2026, 11, 9)), "2026-W46");
  assert.equal(weekKey(utc(2026, 12, 28)), "2026-W53");
  assert.equal(weekKey(utc(2027, 1, 4)), "2027-W01");
  assert.equal(weekKey(utc(2027, 12, 29)), "2027-W52");
});

const at = (n) => utc(2026, 11, 10, 12) + n;
const E = (type, n, extra = {}) => ({ id: `${n}-${extra.logIndex ?? 0}`, block: n, logIndex: extra.logIndex ?? 0, tx: extra.tx ?? `0xtx${n}`, time: at(n), type, trader: "0xAA", marketId: extra.marketId ?? "0x01", ...extra });

test("stops per trade: a bracket from the fill, none, one taken off, the stop's own fill, and an open outside the history", () => {
  const events = [
    // 1: a keeper-filled open with its stop attached in the same transaction, closed by hand later.
    E("open", 1, { tx: "0xa", key: "0xk1", isLong: true, margin: usd(50), size: usd(500), price: 1n, fee: 1n }),
    E("orderCreated", 1, { tx: "0xa", logIndex: 1, orderId: 11n, orderType: 2, isLong: true, triggerPrice: 1n, margin: 0n, size: usd(500) }),
    E("close", 5, { tx: "0xb", key: "0xk1", pnl: usd(5), fee: 1n, payout: 1n, price: 1n }),
    E("orderCancelled", 5, { tx: "0xb", logIndex: 1, orderId: 11n }),
    // 2: no stop at all.
    E("open", 10, { key: "0xk1", isLong: false, margin: usd(50), size: usd(500), price: 1n, fee: 1n }),
    E("close", 12, { key: "0xk1", pnl: usd(-8), fee: 1n, payout: 1n, price: 1n }),
    // 3: a stop that was taken off before the trade ended.
    E("open", 20, { key: "0xk1", isLong: true, margin: usd(50), size: usd(500), price: 1n, fee: 1n }),
    E("orderCreated", 21, { orderId: 12n, orderType: 2, isLong: true, triggerPrice: 1n, margin: 0n, size: usd(500) }),
    E("orderCancelled", 22, { orderId: 12n }),
    E("liquidation", 25, { key: "0xk1", margin: usd(50), price: 1n }),
    // 4: closed by its own stop (the close carries the stop's order id).
    E("open", 30, { key: "0xk1", isLong: true, margin: usd(50), size: usd(500), price: 1n, fee: 1n }),
    E("orderCreated", 30, { logIndex: 1, orderId: 13n, orderType: 2, isLong: true, triggerPrice: 1n, margin: 0n, size: usd(500) }),
    E("orderCreated", 30, { logIndex: 2, orderId: 14n, orderType: 1, isLong: true, triggerPrice: 2n, margin: 0n, size: usd(500) }),
    E("close", 35, { key: "0xk1", pnl: usd(-25), fee: 1n, payout: 1n, price: 1n, orderId: 13n }),
    E("orderExecuted", 35, { logIndex: 1, orderId: 13n }),
    E("orderCancelled", 35, { logIndex: 2, orderId: 14n }),
    // 5: another market whose open came before the history: unknown, unless a stop is seen in place.
    E("close", 40, { marketId: "0x02", key: "0xk2", pnl: usd(-1), fee: 1n, payout: 1n, price: 1n }),
  ];
  const facts = stopFacts(events);
  assert.deepEqual(facts.get("5-0"), { status: "stop", closedByStop: false, removed: false });
  assert.deepEqual(facts.get("12-0"), { status: "none", closedByStop: false, removed: false });
  assert.deepEqual(facts.get("25-0"), { status: "none", closedByStop: false, removed: true });
  assert.deepEqual(facts.get("35-0"), { status: "stop", closedByStop: true, removed: false });
  assert.deepEqual(facts.get("40-0"), { status: "unknown", closedByStop: false, removed: false });
});

const trade = (id, closeTime, net, extra = {}) => ({
  id,
  key: "0xk",
  trader: "0xaa",
  marketId: "0x01",
  isLong: true,
  size: usd(500),
  entry: 1n,
  exit: 1n,
  margin: usd(50),
  leverage: 10,
  volume: usd(1_000),
  realised: net + usd(1),
  fees: usd(1),
  net,
  roe: null,
  openTime: closeTime - 600,
  closeTime,
  liquidated: false,
  partials: 0,
  tx: "0x",
  openTx: "0x",
  ...extra,
});

test("the weekly summary: net after fees, share with a stop, the biggest loss and what a stop at half would have done", () => {
  const week = utc(2026, 11, 9);
  const trades = [
    trade("a", week + D, usd(12)),
    trade("b", week + 2 * D, usd(-40)), // no stop: a stop at half the 50 margin would have closed it at about -26
    trade("c", week + 3 * D, usd(-26), { liquidated: false }),
    trade("d", week + 4 * D, usd(-9)),
    trade("old", week - D, usd(-500)), // last week: not in this one
  ];
  const stops = new Map([
    ["a", { status: "stop", closedByStop: false, removed: false }],
    ["b", { status: "none", closedByStop: false, removed: false }],
    ["c", { status: "stop", closedByStop: true, removed: false }],
    ["d", { status: "unknown", closedByStop: false, removed: false }],
  ]);
  const s = summarizeWeek({ start: week + 3 * H, trades, stops, timeSpent: 2 * H + 15 * 60, noted: new Set(["a", "b"]) });
  assert.equal(s.key, "2026-W46");
  assert.equal(s.trades, 4);
  assert.equal(s.net, usd(12 - 40 - 26 - 9));
  assert.equal(s.fees, usd(4));
  assert.equal(s.wins, 1);
  assert.equal(s.losses, 3);
  assert.equal(s.withStop, 2);
  assert.equal(s.noStop, 1);
  assert.equal(s.unknown, 1);
  assert.equal(s.stopShare, 2 / 3, "trades of unknown status are left out of the share");
  assert.equal(s.biggestLoss.trade.id, "b");
  assert.deepEqual(s.stopEffect, { kind: "half-margin", actual: usd(-40), withStop: usd(-26) });
  assert.equal(s.timeSpent, 2 * H + 15 * 60);
  assert.equal(s.noted, 2);
  assert.deepEqual(s.suggestion, { kind: "stop-every-trade", missing: 1, trades: 3 });
});

test("what a stop did: closed by it, in place, under half the margin already, or unknown", () => {
  const t = (net, extra) => ({ trade: trade("x", NOW, usd(net), extra), stop: "none", closedByStop: false });
  assert.equal(stopEffectOf({ ...t(-25), stop: "stop", closedByStop: true }).kind, "closed-by-stop");
  assert.deepEqual(stopEffectOf({ ...t(-30), stop: "stop" }), { kind: "stop-in-place", actual: usd(-30), liquidated: false });
  assert.equal(stopEffectOf({ ...t(-50, { liquidated: true }), stop: "stop" }).liquidated, true);
  assert.deepEqual(stopEffectOf(t(-10)), { kind: "smaller-than-half", actual: usd(-10) });
  assert.deepEqual(stopEffectOf(t(-51, { liquidated: true })), { kind: "half-margin", actual: usd(-51), withStop: usd(-26) });
  assert.equal(stopEffectOf({ ...t(-10), stop: "unknown" }).kind, "unknown");
  assert.equal(stopEffectOf(t(-10, { margin: null })).kind, "unknown");
});

test("one thing to try: liquidations first, then missing stops, then an outsized loss, long sessions, the journal", () => {
  const week = utc(2026, 11, 9);
  const all = (status) => (list) => new Map(list.map((x) => [x.id, { status, closedByStop: false, removed: false }]));
  const quiet = summarizeWeek({ start: week, trades: [], stops: new Map(), timeSpent: 0, noted: new Set() });
  assert.deepEqual(quiet.suggestion, { kind: "quiet" });
  assert.equal(quiet.stopShare, null);
  assert.equal(quiet.biggestLoss, null);

  const liq = [trade("l", week + H, usd(-50), { liquidated: true, leverage: 200 }), trade("m", week + 2 * H, usd(5))];
  assert.deepEqual(summarizeWeek({ start: week, trades: liq, stops: all("stop")(liq), timeSpent: 0, noted: new Set() }).suggestion, { kind: "lower-leverage", leverage: 200, liquidations: 1 });

  const outsized = [trade("p", week + H, usd(-5)), trade("q", week + 2 * H, usd(-6)), trade("r", week + 3 * H, usd(-30))];
  assert.deepEqual(summarizeWeek({ start: week, trades: outsized, stops: all("stop")(outsized), timeSpent: 0, noted: new Set(["p", "q", "r"]) }).suggestion, { kind: "size-down", ratio: 5 });

  const calm = [trade("s", week + H, usd(4)), trade("t", week + 2 * H, usd(-2))];
  assert.equal(summarizeWeek({ start: week, trades: calm, stops: all("stop")(calm), timeSpent: 11 * H, noted: new Set(["s", "t"]) }).suggestion.kind, "shorter-sessions");
  assert.deepEqual(summarizeWeek({ start: week, trades: calm, stops: all("stop")(calm), timeSpent: H, noted: new Set() }).suggestion, { kind: "journal", noted: 0, trades: 2 });
  assert.deepEqual(summarizeWeek({ start: week, trades: calm, stops: all("stop")(calm), timeSpent: H, noted: new Set(["s", "t"]) }).suggestion, { kind: "keep-going" });
});

test("the indexer's daily figures add up to the week", () => {
  const day = Math.floor(utc(2026, 11, 9) / D);
  const days = [
    { i: day - 1, r: usd(100), f: usd(1), t: 3, x: 0 },
    { i: day, r: usd(-20), f: usd(2), t: 2, x: 1 },
    { i: day + 6, r: usd(5), f: usd(0.5), t: 1, x: 0 },
    { i: day + 7, r: usd(9), f: 0n, t: 1, x: 0 },
  ];
  assert.deepEqual(weekFromDays(days, utc(2026, 11, 12)), { net: usd(-20 - 2 + 5 - 0.5), trades: 3, liquidations: 1 });
});

// ─────────────────────────────── Streaks ───────────────────────────────

// Mondays: wk(0) 28 Sep, wk(1..4) 5, 12, 19 and 26 Oct, wk(5..8) 2 to 23 Nov, wk(10) 7 Dec 2026.
const W0 = utc(2026, 9, 28);
const wk = (n) => W0 + n * WEEK;
const plan = { withStop: 2, noStop: 0, reviewed: false, practised: false };
const sloppy = { withStop: 1, noStop: 1, reviewed: false, practised: false };
const facts = (entries) => new Map(entries.map(([n, f]) => [wk(n), f]));

test("streak: weeks count for stops on every trade, a review or practice, never for volume or results", () => {
  const s = computeStreak(facts([[0, plan], [1, { ...sloppy, reviewed: true }], [2, { withStop: 0, noStop: 0, reviewed: false, practised: true }]]), wk(2) + 3 * D);
  assert.equal(s.weeks, 3);
  assert.equal(s.status, "active");
  assert.deepEqual(s.history.map((h) => h.reasons), [["plan"], ["review"], ["practice"]]);
  // Trades of unknown status alone neither count nor count against.
  const unknownOnly = computeStreak(facts([[0, { withStop: 0, noStop: 0, reviewed: false, practised: false }]]), wk(0) + D);
  assert.equal(unknownOnly.status, "new");
  assert.equal(unknownOnly.weeks, 0);
});

test("streak: a quiet week only waits, one freeze a month covers a sloppy week, without one the streak pauses but keeps its count", () => {
  // Weeks 0-1 count; 2 is quiet; 3 is sloppy (October's freeze); 4 is sloppy again in October: paused; 5 counts.
  // (Week 6 is the current week, so it is still open.)
  const f = facts([[0, plan], [1, plan], [3, sloppy], [4, sloppy], [5, plan]]);
  const at4 = computeStreak(f, wk(6) + D);
  assert.deepEqual(at4.history.map((h) => h.state), ["counted", "counted", "rest", "frozen", "paused", "counted", "open"]);
  assert.equal(at4.weeks, 3, "the count never goes down");
  assert.equal(at4.status, "active", "the week that counted resumed it");

  const paused = computeStreak(facts([[0, plan], [1, plan], [3, sloppy], [4, sloppy]]), wk(6) + D);
  assert.equal(paused.status, "paused");
  assert.equal(paused.weeks, 2);

  // A new month brings a new freeze: October's covered week 3, November's covers week 8, December's is untouched.
  const nov = computeStreak(facts([[0, plan], [3, sloppy], [8, sloppy]]), wk(10) + D);
  assert.equal(nov.history.find((h) => h.start === wk(3)).state, "frozen");
  assert.equal(nov.history.find((h) => h.start === wk(8)).state, "frozen");
  assert.equal(nov.status, "active");
  assert.equal(nov.freezesLeft, 1, "December's freeze is still there");
  assert.equal(computeStreak(facts([[0, plan], [1, sloppy]]), wk(3) + D).freezesLeft, 0, "October's was used");
});

test("streak: the current week and last week stay open, so a late review repairs last week", () => {
  const now = wk(3) + 2 * D;
  const before = computeStreak(facts([[0, plan], [1, plan], [2, sloppy]]), now);
  assert.deepEqual(before.history.map((h) => h.state), ["counted", "counted", "open", "open"]);
  assert.equal(reviewable(wk(2), now), true);
  assert.equal(reviewable(wk(1), now), false);
  const repaired = computeStreak(facts([[0, plan], [1, plan], [2, { ...sloppy, reviewed: true }]]), now);
  assert.equal(repaired.weeks, 3);
  // Once the repair window has passed, the sloppy week is decided: here, by the freeze.
  const later = computeStreak(facts([[0, plan], [1, plan], [2, sloppy]]), wk(4) + D);
  assert.equal(later.history[2].state, "frozen");
});

test("practice: a challenge running during the week", () => {
  const attempts = [{ startedAt: wk(0) + D, endedAt: wk(0) + 2 * D }, { startedAt: wk(2) + D, endedAt: null }];
  assert.equal(practisedIn(attempts, wk(0), wk(5)), true);
  assert.equal(practisedIn(attempts, wk(1), wk(5)), false);
  assert.equal(practisedIn(attempts, wk(3), wk(3) + D), true, "still running");
});

// ─────────────────────────────── Notification budget ───────────────────────────────

test("notifications: liquidation risk always, then your own alerts up to the cap, then the review, then follows", () => {
  const day = "2026-11-11";
  let b = null;
  const send = (kind, hour = 12) => {
    const r = takePush(b, kind, day, hour);
    b = r.budget;
    return r;
  };
  for (let i = 0; i < PUSH_DAILY_CAP - 2; i++) assert.equal(send("own").allow, true);
  assert.equal(send("social").reason, "cap", "follows leave two slots for the kinds above them");
  assert.equal(send("review").allow, true);
  assert.equal(send("review").reason, "cap", "the review leaves one slot for your own alerts");
  assert.equal(send("own").allow, true);
  assert.equal(send("own").reason, "cap");
  assert.equal(send("risk").allow, true, "liquidation warnings always come through");
  assert.equal(b.sent, PUSH_DAILY_CAP + 1);
  assert.equal(b.held, 3);
  // A new day starts a new budget.
  assert.equal(takePush(b, "own", "2026-11-12", 9).allow, true);
});

test("notifications: quiet hours hold the review and follows, never risk or your own alerts", () => {
  assert.equal(takePush(null, "review", "d", 23).reason, "quiet");
  assert.equal(takePush(null, "social", "d", 6).reason, "quiet");
  assert.equal(takePush(null, "review", "d", 7).allow, true);
  assert.equal(takePush(null, "own", "d", 2).allow, true);
  assert.equal(takePush(null, "risk", "d", 3).allow, true);
});

test("notifications: kinds from tags, stored budgets, local days and the relay's review minute", () => {
  assert.equal(kindOfTag("liq-0xabc-0.5"), "risk");
  assert.equal(kindOfTag("liq-12-3"), "risk");
  assert.equal(kindOfTag("follow-9-1"), "social");
  assert.equal(kindOfTag("review-2026-W46"), "review");
  assert.equal(kindOfTag("fill-42"), "own");
  assert.equal(kindOfTag("1731312000000-ab12cd"), "own", "price alerts");
  assert.equal(kindOfTag(undefined), "own");
  assert.equal(reviveBudget({ day: "x", sent: 2, held: -1, byKind: { risk: 1 } }).held, 0);
  assert.equal(reviveBudget("nope"), null);
  assert.match(localDayKey(Date.UTC(2026, 10, 11, 12)), /^2026-11-1[01]$/);
  // Monday 09:00 in New York (UTC-5 in November) is Monday 14:00 UTC; in Tokyo (UTC+9) it is Monday 00:00 UTC.
  assert.equal(reviewMinuteUtc(300), 14 * 60);
  assert.equal(reviewMinuteUtc(-540), 0);
  // Auckland (UTC+13): Sunday 20:00 UTC, the end of the UTC week.
  assert.equal(reviewMinuteUtc(-780), 7 * 24 * 60 - 4 * 60);
});

test("notifications: the Monday reminder is due at 09:00 local once the UTC week has ended", () => {
  const monday = utc(2026, 11, 9);
  // New York: 14:00 UTC on Monday.
  assert.equal(reviewDelayMinutes(reviewMinuteUtc(300)), 14 * 60);
  assert.equal(reviewDueAt(monday + 15 * H, reviewMinuteUtc(300)), monday + 14 * H);
  assert.equal(reviewDueAt(monday + 13 * H, reviewMinuteUtc(300)), monday + 14 * H - WEEK, "before it: last week's");
  // Auckland's Monday 09:00 comes before the week ends: it waits for Monday 00:00 UTC (13:00 there).
  assert.equal(reviewDelayMinutes(reviewMinuteUtc(-780)), 0);
  assert.equal(reviewDueAt(monday + H, reviewMinuteUtc(-780)), monday);
  // Hawaii (UTC-10): 19:00 UTC.
  assert.equal(reviewDueAt(monday + 20 * H, reviewMinuteUtc(600)), monday + 19 * H);
});

// ─────────────────────────────── Macro calendar ───────────────────────────────

test("macro calendar: Eastern times to UTC across daylight saving, in order, and the next day and a half", () => {
  assert.equal(easternToUtc("2026-11-10", "08:30"), utc(2026, 11, 10, 13, 30), "CPI in standard time");
  assert.equal(easternToUtc("2027-04-13", "08:30"), utc(2027, 4, 13, 12, 30), "CPI in daylight time");
  assert.equal(easternToUtc("2026-10-28", "14:00"), utc(2026, 10, 28, 18), "FOMC before the clocks change");
  assert.equal(easternToUtc("2026-12-09", "14:00"), utc(2026, 12, 9, 19), "FOMC after");
  assert.equal(easternToUtc("2027-03-10", "08:30"), utc(2027, 3, 10, 13, 30), "before the second Sunday of March 2027");
  assert.equal(easternToUtc("2027-11-05", "08:30"), utc(2027, 11, 5, 12, 30), "before the first Sunday of November 2027");
  for (let i = 1; i < MACRO_EVENTS.length; i++) assert.ok(MACRO_EVENTS[i - 1].at < MACRO_EVENTS[i].at, "sorted and distinct");
  assert.equal(MACRO_EVENTS.filter((e) => e.kind === "fomc").length, 16);
  assert.deepEqual(upcomingMacro(utc(2026, 12, 9, 12)).map((e) => e.kind), ["fomc", "cpi"]);
  assert.deepEqual(upcomingMacro(utc(2026, 11, 20)), []);
});

// ─────────────────────────────── Today ───────────────────────────────

test("today: distance to stop and liquidation per position, closest to liquidation first", () => {
  const cues = positionCues([
    { key: "a", marketId: "0x1", isLong: true, mark: 100, liquidationPrice: 90, stopPrice: 95 },
    { key: "b", marketId: "0x2", isLong: false, mark: 50, liquidationPrice: 50.5, stopPrice: null },
    { key: "c", marketId: "0x3", isLong: true, mark: null, liquidationPrice: 90, stopPrice: null },
  ]);
  assert.deepEqual(cues.map((c) => c.key), ["b", "a"]);
  assert.equal(cues[0].tone, "close");
  assert.equal(cues[0].toStop, null);
  assert.ok(Math.abs(cues[0].toLiquidation - 0.01) < 1e-9);
  assert.ok(Math.abs(cues[1].toStop - 0.05) < 1e-9);
  assert.equal(cues[1].tone, "calm");
});

test("today: alerts within 1% of triggering", () => {
  const price = { "0x1": 100, "0x2": 100 };
  const cues = alertCues(
    [
      { id: "near", marketId: "0x1", price: 100.6, direction: "above", firedAt: null },
      { id: "far", marketId: "0x1", price: 105, direction: "above", firedAt: null },
      { id: "fired", marketId: "0x2", price: 99.5, direction: "below", firedAt: 1 },
      { id: "below", marketId: "0x2", price: 99.2, direction: "below", firedAt: null },
    ],
    (id) => price[id] ?? null,
  );
  assert.deepEqual(cues.map((c) => c.id), ["near", "below"]);
});

test("today: unusual funding against the market's own history, or a fixed level without one", () => {
  assert.equal(Math.round(fundingAprBps(10n ** 18n / (365n * 86_400n))), 10_000, "100% a year");
  assert.equal(isUnusualFunding(6_000, null), true);
  assert.equal(isUnusualFunding(-6_000, null), true);
  assert.equal(isUnusualFunding(2_000, null), false);
  const calm = Array.from({ length: 48 }, (_, i) => (i % 2 ? 400 : -500));
  assert.equal(isUnusualFunding(1_600, calm), true, "four times its typical level");
  assert.equal(isUnusualFunding(900, calm), false, "below the floor");
  assert.equal(isUnusualFunding(1_200, Array.from({ length: 48 }, () => 1_000)), false, "normal for this market");
  const cues = fundingCues([
    { marketId: "0x1", aprBps: 8_000, history: null, isLong: true },
    { marketId: "0x2", aprBps: -9_000, history: null, isLong: true },
    { marketId: "0x3", aprBps: 100, history: null, isLong: null },
  ]);
  assert.deepEqual(cues, [{ marketId: "0x2", aprBps: -9_000, pays: false }, { marketId: "0x1", aprBps: 8_000, pays: true }]);
  // 1,000 at 100% a year pays about 0.91 every 8 hours.
  assert.ok(Math.abs(fundingPer8h(1_000, 10_000, true) - 1_000 * (8 / 8_760)) < 1e-9);
});
