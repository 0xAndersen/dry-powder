import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeFunctionData, encodeFunctionData, toFunctionSignature } from "viem";
import { perpEngineAbi } from "../src/abi.mjs";
import { GUARD_ABI, MAX_GUARD_SECONDS, guardCalls, hotReasons, makeGuardController, makeVolSignal } from "../src/guard.mjs";

// Seeded normal draws (mulberry32 + Box-Muller), so the paths are the same on every run.
function rng(seed) {
  let a = seed >>> 0;
  const u = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return () => Math.sqrt(-2 * Math.log(u() + 1e-12)) * Math.cos(2 * Math.PI * u());
}

/** 1 s medians: efficient log price with per-second vol `sigma * mult(t)`, plus iid noise of `etaBp`. */
function path({ seconds, sigma, etaBp = 0.5, mult = () => 1, jumps = {}, seed = 1, p0 = 100_000 }) {
  const z = rng(seed);
  let x = Math.log(p0);
  const out = [];
  for (let s = 0; s < seconds; s += 1) {
    x += sigma * mult(s) * z() + (jumps[s] ?? 0);
    out.push(Math.exp(x + etaBp * 1e-4 * z()));
  }
  return out;
}

const BTC = 0.5 / Math.sqrt(365.25 * 86_400);
const market = { id: "0xbtc", symbol: "BTC-USD-TURBO", feed: "BTC" };

/** Runs a price path through the signal and the controller at 1 s steps; returns the actions with their second. */
function run(prices, { signal = makeVolSignal({ annualVol: 0.5 }), ctlOpts = {}, extra = () => ({}), ok = () => true } = {}) {
  let t = 1_000_000;
  const ctl = makeGuardController({ now: () => t, ...ctlOpts });
  const actions = [];
  const vh = [];
  prices.forEach((p, s) => {
    t += 1_000;
    const r = signal.sample(p, t);
    vh.push(signal.vhat());
    const hot = hotReasons({ markets: [market], signals: new Map([["BTC", signal]]), lastMove: new Map([["BTC", r]]), feedSeenAt: new Map([["BTC", t]]), latency: null, lastTickAt: t, now: t, ...extra(s, t) });
    for (const a of ctl.plan({ markets: [market], hot, chainNow: Math.floor(t / 1000) })) {
      actions.push({ s, kind: a.kind, reasons: a.reasons ?? [], until: a.until });
      ctl.done(a, ok(a, s));
    }
  });
  return { actions, vh, ctl };
}

test("a normal day never trips the guard (beyond the start-up clear)", () => {
  const { actions, vh } = run(path({ seconds: 3_600, sigma: BTC, seed: 7 }));
  assert.deepEqual(actions.map((a) => a.kind), ["clear"], "only the start-up clear, after the 60 s cool-down");
  assert.equal(actions[0].s, 59);
  const tail = vh.slice(120);
  const mean = tail.reduce((a, b) => a + b, 0) / tail.length;
  assert.ok(Math.abs(mean - 1) < 0.15, `vhat averages the normal day (${mean.toFixed(3)})`);
  assert.ok(Math.max(...tail) < 1.8, `and stays well under 2 (max ${Math.max(...tail).toFixed(3)})`);
});

test("a 3x volatility spike trips within a minute; it clears after the spike and the cool-down", () => {
  // 10 min normal, 5 min at three times the normal day, 10 min normal.
  const prices = path({ seconds: 1_500, sigma: BTC, seed: 11, mult: (s) => (s >= 600 && s < 900 ? 3 : 1) });
  const { actions } = run(prices);
  const arms = actions.filter((a) => a.kind === "arm");
  const clears = actions.filter((a) => a.kind === "clear" && a.s > 600);
  assert.ok(arms.length >= 1, "armed");
  assert.ok(arms[0].s >= 600 && arms[0].s < 660, `armed ${arms[0].s - 600} s into the spike`);
  assert.ok(arms[0].reasons.includes("vol"));
  assert.equal(clears.length, 1, "cleared once");
  assert.ok(clears[0].s > 900 + 60, `cleared ${clears[0].s - 900} s after the spike ended (cool-down included)`);
  assert.ok(clears[0].s < 900 + 300, "and not much later");
});

test("a single 7 sigma move trips at once (vhat alone would not); it clears after 60 s of calm", () => {
  const ref = makeVolSignal({ annualVol: 0.5 }).ref;
  // A calm path, then exactly 7 normal moves in the published median between seconds 199 and 200.
  const prices = path({ seconds: 400, sigma: BTC, seed: 3 });
  const k = (prices[199] * Math.exp(7 * ref)) / prices[200];
  for (let s = 200; s < prices.length; s += 1) prices[s] *= k;
  const { actions, vh } = run(prices);
  const arm = actions.find((a) => a.kind === "arm");
  assert.equal(arm?.s, 200, "armed on the move itself");
  assert.deepEqual(arm.reasons, ["jump"]);
  assert.ok(vh[200] < 2, `vhat ${vh[200].toFixed(2)} stays under 2`);
  const clear = actions.find((a) => a.kind === "clear" && a.s > 200);
  assert.equal(clear?.s, 260, "cleared after the 60 s cool-down");
});

test("a 5 sigma move does not trip; 6 sigma is the line", () => {
  const sig = makeVolSignal({ annualVol: 0.5 });
  assert.equal(sig.isJump(5 * sig.ref), false);
  assert.equal(sig.isJump(-6.01 * sig.ref), true);
  assert.equal(sig.isJump(null), false);
  // The normal 1 s move includes the noise of two samples: sqrt(sigma^2 + 2 eta^2).
  assert.ok(Math.abs(sig.ref - Math.sqrt(BTC ** 2 + 2 * 0.5e-4 ** 2)) < 1e-15);
});

test("while it stays tripped the cap is re-armed before the engine's hour runs out", () => {
  const prices = path({ seconds: 4_000, sigma: BTC, seed: 5, mult: (s) => (s >= 100 ? 3 : 1) });
  const { actions } = run(prices, { ctlOpts: { holdS: 3_000, rearmS: 600 } });
  const arms = actions.filter((a) => a.kind === "arm");
  assert.ok(arms.length >= 2, "armed again");
  const gap = arms[1].s - arms[0].s;
  assert.ok(gap >= 2_390 && gap <= 2_410, `re-armed ${gap} s later: 10 minutes before the first cap lapsed`);
  assert.equal(arms[1].until - arms[0].until, gap);
});

test("the keeper's own speed trips it: p95 past 1 s, a stalled loop, a quiet feed", () => {
  const sig = makeVolSignal({ annualVol: 0.5 });
  const base = { markets: [market], signals: new Map([["BTC", sig]]), lastMove: new Map(), now: 100_000, lastTickAt: 100_000, feedSeenAt: new Map([["BTC", 100_000]]) };
  assert.deepEqual(hotReasons({ ...base, latency: { n: 10, p95Ms: 900 } }).get(market.id), []);
  assert.deepEqual(hotReasons({ ...base, latency: { n: 10, p95Ms: 1_200 } }).get(market.id), ["latency"]);
  assert.deepEqual(hotReasons({ ...base, latency: { n: 2, p95Ms: 5_000 } }).get(market.id), [], "fewer than 3 samples is not a p95");
  assert.deepEqual(hotReasons({ ...base, lastTickAt: 94_000 }).get(market.id), ["stall"]);
  assert.deepEqual(hotReasons({ ...base, feedSeenAt: new Map([["BTC", 94_000]]) }).get(market.id), ["feed"]);
  // Through the controller: slow for 2 minutes, then fast again.
  const prices = path({ seconds: 400, sigma: BTC, seed: 9 });
  const { actions } = run(prices, { extra: (s) => ({ latency: { n: 20, p95Ms: s >= 100 && s < 220 ? 1_500 : 400 } }) });
  const arm = actions.find((a) => a.kind === "arm");
  assert.equal(arm?.s, 100);
  assert.deepEqual(arm.reasons, ["latency"]);
  assert.equal(actions.find((a) => a.kind === "clear" && a.s > 100)?.s, 279, "60 s after the last slow second");
});

test("a failed arm is retried with a growing backoff; a failed start-up clear means nothing was armed", () => {
  const ref = makeVolSignal({ annualVol: 0.5 }).ref;
  let failures = 2;
  const prices = path({ seconds: 300, sigma: BTC, seed: 4, jumps: { 100: 10 * ref, 101: 10 * ref, 102: 10 * ref, 103: 10 * ref, 104: 10 * ref, 105: 10 * ref, 106: 10 * ref, 107: 10 * ref } });
  const { actions, ctl } = run(prices, { ok: (a) => (a.kind === "clear" ? false : failures-- <= 0) });
  const arms = actions.filter((a) => a.kind === "arm").map((a) => a.s);
  assert.deepEqual(arms.slice(0, 3), [100, 102, 106], "retried after 2 s, then 4 s");
  assert.equal(actions.filter((a) => a.kind === "clear" && a.s < 100).length, 1, "the start-up clear is not retried");
  assert.equal(ctl.status()["BTC-USD-TURBO"].trips, 1);
});

test("one jump whose arm fails is still capped: the arm is retried for as long as the cool-down lasts", () => {
  const ref = makeVolSignal({ annualVol: 0.5 }).ref;
  const prices = path({ seconds: 300, sigma: BTC, seed: 8 });
  const k = (prices[99] * Math.exp(7 * ref)) / prices[100];
  for (let s = 100; s < prices.length; s += 1) prices[s] *= k;
  let failures = 2;
  const { actions, ctl } = run(prices, { ok: (a) => a.kind === "clear" || failures-- <= 0 });
  assert.deepEqual(actions.filter((a) => a.kind === "arm").map((a) => a.s), [100, 102, 106], "the jump was a single second");
  assert.equal(ctl.status()["BTC-USD-TURBO"].trips, 1);
  assert.equal(actions.find((a) => a.kind === "clear" && a.s > 100)?.s, 160, "cleared 60 s after the jump");
});

test("the two guardian calls are isolated and encode against their ABI", () => {
  const id = `0x${"ab".repeat(32)}`;
  // The engine caps for a duration from the block that runs the call: until 3,000 s from now is 3,000 s.
  const arm = guardCalls.arm(id, 1000, 1_800_000_000, 1_800_000_000 - 3_000);
  assert.equal(arm.functionName, "setLeverageGuard");
  assert.deepEqual(arm.args, [id, 1000, 3_000]);
  assert.match(encodeFunctionData({ abi: GUARD_ABI, ...arm }), /^0x[0-9a-f]{8}/);
  assert.equal(guardCalls.arm(id, 1000, 1_800_009_999, 1_800_000_000).args[2], MAX_GUARD_SECONDS, "an hour at most");
  assert.equal(guardCalls.arm(id, 1000, 1_799_999_000, 1_800_000_000).args[2], 1, "at least a second");
  const clear = guardCalls.clear(id);
  assert.equal(clear.functionName, "clearLeverageGuard");
  assert.match(encodeFunctionData({ abi: GUARD_ABI, ...clear }), /^0x[0-9a-f]{8}/);
});

test("the guardian calls are the engine's own (the generated ABI): same names, same arguments, same calldata", () => {
  for (const item of GUARD_ABI) {
    const engine = perpEngineAbi.find((x) => x.type === "function" && x.name === item.name);
    assert.ok(engine, `the engine has ${item.name}`);
    assert.equal(toFunctionSignature(item), toFunctionSignature(engine));
  }
  // What the guard sends, encoded with the engine's own ABI: a selector or an argument the engine does not take
  // throws here, so the keeper and the contract cannot drift apart again.
  const id = `0x${"cd".repeat(32)}`;
  for (const call of [guardCalls.arm(id, 1000, 1_800_003_000, 1_800_000_000), guardCalls.clear(id)]) {
    const data = encodeFunctionData({ abi: perpEngineAbi, ...call });
    assert.equal(data, encodeFunctionData({ abi: GUARD_ABI, ...call }), call.functionName);
    assert.equal(decodeFunctionData({ abi: perpEngineAbi, data }).functionName, call.functionName);
  }
});

test("a hold longer than the engine's hour is cut to it, so the cap is re-armed before it lapses", () => {
  const ctl = makeGuardController({ holdS: 7_200, now: () => 0 });
  const m = { id: "0x01", symbol: "BTC-USD-TURBO" };
  const [arm] = ctl.plan({ markets: [m], hot: new Map([[m.id, ["vol"]]]), chainNow: 1_000 });
  assert.equal(arm.until, 1_000 + MAX_GUARD_SECONDS);
});
