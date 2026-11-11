import assert from "node:assert/strict";
import { test } from "node:test";
import { makeLatency, makeNoiseMeter, makeRate, percentile } from "../src/metrics.mjs";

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

/** An hour of 1 s medians: efficient move `sigmaBp` per second plus iid noise `etaBp`; the estimates. */
function measure(sigmaBp, etaBp, seed) {
  const z = rng(seed);
  const meter = makeNoiseMeter();
  let x = Math.log(3_000);
  for (let s = 0; s < 3_600; s += 1) {
    x += sigmaBp * 1e-4 * z();
    meter.sample("ETH", Math.exp(x + etaBp * 1e-4 * z()), s * 1_000);
  }
  return meter.estimate("ETH");
}

test("noise: both estimators recover the median's microstructure noise from an hour of 1 s samples", () => {
  for (const [sigmaBp, etaBp] of [[0.9, 0.5], [1.2, 1.0], [0.9, 0.25]]) {
    const runs = [1, 2, 3, 4, 5].map((seed) => measure(sigmaBp, etaBp, seed));
    const avg = (k) => runs.reduce((a, r) => a + r[k], 0) / runs.length;
    assert.ok(Math.abs(avg("etaAcBp") - etaBp) < 0.15, `autocovariance: ${avg("etaAcBp").toFixed(3)} for ${etaBp} bp`);
    assert.ok(Math.abs(avg("etaSigBp") - etaBp) < 0.2, `1 s vs 60 s: ${avg("etaSigBp").toFixed(3)} for ${etaBp} bp`);
    assert.ok(Math.abs(avg("sigma1sBp") - sigmaBp) < 0.15, `efficient vol: ${avg("sigma1sBp").toFixed(3)} for ${sigmaBp} bp`);
    assert.ok(Math.abs(avg("sd1sBp") - Math.sqrt(sigmaBp ** 2 + 2 * etaBp ** 2)) < 0.1, "plain 1 s deviation includes both");
    assert.equal(runs[0].n, 3_599);
  }
});

test("noise: a clean random walk shows next to none; too few samples show nothing", () => {
  const r = measure(0.9, 0, 9);
  assert.ok(r.etaAcBp < 0.2, `autocovariance ${r.etaAcBp}`);
  assert.ok(r.etaSigBp < 0.25, `1 s vs 60 s ${r.etaSigBp}`);
  const m = makeNoiseMeter();
  for (let s = 0; s < 10; s += 1) m.sample("BTC", 100 + s, s * 1_000);
  assert.deepEqual(m.estimate("BTC"), { n: 9, sd1sBp: null, etaAcBp: null, etaSigBp: null, sigma1sBp: null });
});

test("noise: gaps (no quote, a late sample) are never counted as moves", () => {
  const m = makeNoiseMeter();
  let t = 0;
  for (let s = 0; s < 100; s += 1) m.sample("EUR", 1.08, (t += 1_000));
  m.sample("EUR", null, (t += 1_000)); // a closed market
  m.sample("EUR", 1.2, (t += 1_000)); // reopens 11% away: not a 1 s move
  for (let s = 0; s < 50; s += 1) m.sample("EUR", 1.2, (t += 1_000));
  m.sample("EUR", 1.3, (t += 5_000)); // the sampler stalled for 5 s
  m.sample("EUR", 1.3, (t += 200)); // a double sample is ignored
  const e = m.estimate("EUR");
  assert.equal(e.sd1sBp, 0, "every counted move is a real 1 s move, all zero");
  assert.equal(e.n, 99 + 50);
});

test("latency: nearest-rank p50/p95 over the window; samples older than the window drop out", () => {
  let t = 0;
  const lat = makeLatency({ windowMs: 3_600_000, now: () => t });
  for (let i = 1; i <= 100; i += 1) lat.record("liquidation", i * 10, i);
  lat.record("fill", 5_000, 100);
  const liq = lat.summary("liquidation");
  assert.deepEqual([liq.n, liq.p50Ms, liq.p95Ms, liq.maxMs], [100, 500, 950, 1_000]);
  assert.equal(liq.sendP50Ms, 50);
  assert.equal(lat.summary().n, 101, "all kinds together");
  assert.equal(lat.summary().p95Ms, 960);
  t = 1_800_000;
  lat.record("fill", 100);
  assert.equal(lat.summary("fill", 600_000).n, 1, "a shorter window sees only the recent sample");
  t = 3_600_001;
  assert.equal(lat.summary("liquidation").n, 0, "an hour later the old samples are gone");
  assert.equal(lat.summary("fill").n, 1);
  assert.equal(percentile([], 0.95), null);
});

test("rates count the last minute", () => {
  let t = 0;
  const rate = makeRate({ now: () => t });
  for (let i = 0; i < 90; i += 1) {
    t = i * 1_000;
    rate.hit();
  }
  assert.equal(rate.count(), 61, "hits within the last 60 s, both ends included");
  t += 120_000;
  assert.equal(rate.count(), 0);
});
