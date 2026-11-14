// Tests for the simulation pipeline: determinism, the price path's calibration, the keeper latency distribution,
// scenario loading, and the headline economic invariants (the launch config keeps the vault ahead; the keeper-order
// path defends against latency and cancel-replace).

import { test } from "node:test";
import assert from "node:assert/strict";
import { makeRng } from "../src/rng.mjs";
import { buildPath } from "../src/prices.mjs";
import { drawReactionMs } from "../src/keeper.mjs";
import { runStrategy, defaultLevers } from "../src/engine.mjs";
import { hedgedPairs } from "../src/strategies/hedged-pairs.mjs";
import { momentum } from "../src/strategies/momentum.mjs";
import { latencyArb } from "../src/strategies/latency-arb.mjs";
import { cancelReplace } from "../src/strategies/cancel-replace.mjs";
import { loadScenarios, validateScenario } from "../src/scenarios.mjs";
import { vaultPerMillion, attackerPerMillion, percentile } from "../src/stats.mjs";

test("RNG is deterministic and reproducible from a seed", () => {
  const a = makeRng(123);
  const b = makeRng(123);
  const xs = Array.from({ length: 5 }, () => a.uniform());
  const ys = Array.from({ length: 5 }, () => b.uniform());
  assert.deepEqual(xs, ys);
  assert.notEqual(makeRng(124).uniform(), xs[0]);
});

test("a run is deterministic for a fixed seed", () => {
  const opts = { strategyFn: hedgedPairs, marketName: "BTC-USD-TURBO", seed: 7, hours: 4, params: { leverage: 2000 } };
  const r1 = runStrategy(hedgedPairs, opts).rounds;
  const r2 = runStrategy(hedgedPairs, opts).rounds;
  assert.equal(r1.length, r2.length);
  assert.equal(vaultPerMillion(r1), vaultPerMillion(r2));
});

test("price path 1 s volatility matches the ordinary-day calibration", () => {
  // BTC ordinary day: annual vol 0.5 -> ~0.89 bp/s. The realised sd of 1 s oracle log moves should be close.
  const rng = makeRng(1);
  const path = buildPath({ market: "BTC", seconds: 3 * 3600, tickMs: 250, rng, model: "studentt" });
  const tps = path.ticksPerSecond;
  const moves = [];
  let prev = path.oracle(0);
  for (let i = tps; i < path.n; i += tps) {
    const p = path.oracle(i);
    moves.push(Math.log(p / prev));
    prev = p;
  }
  const mean = moves.reduce((a, b) => a + b, 0) / moves.length;
  const sd = Math.sqrt(moves.reduce((a, b) => a + (b - mean) ** 2, 0) / (moves.length - 1)) * 1e4;
  // Ordinary-day efficient vol ~0.89 bp; the oracle adds a little venue noise. Allow a wide band (GARCH clusters).
  assert.ok(sd > 0.5 && sd < 2.5, `1 s sd ${sd.toFixed(3)} bp outside [0.5, 2.5]`);
});

test("keeper reaction latency matches the calibrated p50/p95 on Arc", () => {
  const rng = makeRng(2);
  const draws = Array.from({ length: 20000 }, () => drawReactionMs(rng, { profile: "arc", stall: false }));
  draws.sort((a, b) => a - b);
  const p50 = percentile(draws, 0.5);
  const p95 = percentile(draws, 0.95);
  assert.ok(Math.abs(p50 - 350) < 60, `p50 ${p50.toFixed(0)} not ~350 ms`);
  assert.ok(Math.abs(p95 - 750) < 150, `p95 ${p95.toFixed(0)} not ~750 ms`);
});

test("scenario format validates and the built-ins load", () => {
  const s = validateScenario({ name: "x", market: "BTC-USD-TURBO", moves: [{ movePct: -5, durationSeconds: 10 }] });
  assert.equal(s.moves[0].holdSeconds, 0);
  assert.throws(() => validateScenario({ name: "y", market: "BTC-USD-TURBO", moves: [] }));
  const builtins = loadScenarios();
  assert.ok(builtins.length >= 1);
  for (const b of builtins) assert.ok(b.source, `scenario ${b.name} has a source`);
});

test("launch config: the hedged-pair farm leaves the vault ahead at the 2000x cap", () => {
  // Volatile day, guard on, no top bands: the binding launch case. Vault profit per $1M must be positive.
  const levers = { ...defaultLevers(), guardEnabled: true, openTopBand: false };
  let rounds = [];
  for (let s = 0; s < 6; s += 1) {
    const { rounds: r } = runStrategy(hedgedPairs, { strategyFn: hedgedPairs, marketName: "BTC-USD-TURBO", seed: 200 + s, hours: 12, volMultiplier: 2, levers, params: { leverage: 2000, everySeconds: 30 } });
    rounds = rounds.concat(r);
  }
  assert.ok(vaultPerMillion(rounds) > 0, `vault/$1M ${vaultPerMillion(rounds).toFixed(1)} should be positive at the launch cap`);
  assert.ok(attackerPerMillion(rounds, { infra: true }) < 0, "attacker EV should be negative at the launch cap");
});

test("momentum at extreme leverage does not beat the vault", () => {
  let rounds = [];
  for (let s = 0; s < 4; s += 1) {
    const { rounds: r } = runStrategy(momentum, { strategyFn: momentum, marketName: "ETH-USD-TURBO", seed: 300 + s, hours: 12, params: { leverage: 2000 } });
    rounds = rounds.concat(r);
  }
  assert.ok(vaultPerMillion(rounds) > 0, `momentum vault/$1M ${vaultPerMillion(rounds).toFixed(1)} should be positive`);
});

test("the keeper-order path defends latency arb (no stale-price edge in Turbo)", () => {
  let rounds = [];
  for (let s = 0; s < 4; s += 1) {
    const { rounds: r } = runStrategy(latencyArb, { strategyFn: latencyArb, marketName: "BTC-USD-TURBO", seed: 400 + s, hours: 12, params: { mode: "order", leverage: 2000 } });
    rounds = rounds.concat(r);
  }
  // Fills at the next price, so seeing the fast venue buys no edge: the attacker EV is not positive.
  assert.ok(attackerPerMillion(rounds, { infra: true }) <= 1, `order-path latency arb EV ${attackerPerMillion(rounds, { infra: true }).toFixed(1)} should be ~0 or negative`);
});

test("cancel-replace optionality does not beat the vault", () => {
  let rounds = [];
  for (let s = 0; s < 4; s += 1) {
    const { rounds: r } = runStrategy(cancelReplace, { strategyFn: cancelReplace, marketName: "BTC-USD-TURBO", seed: 500 + s, hours: 12, params: { leverage: 2000 } });
    rounds = rounds.concat(r);
  }
  assert.ok(attackerPerMillion(rounds, { infra: true }) <= 1, `cancel-replace EV ${attackerPerMillion(rounds, { infra: true }).toFixed(1)} should be ~0 or negative`);
});
