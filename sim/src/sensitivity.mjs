// Sensitivity of each strategy to the levers, and the parameter set at which no strategy has positive expected
// value beyond a stated tolerance. The levers (BRIEF.md task 4): the profit share or a spread by hold time, the
// minimum hold, the leverage caps, the per-account caps, and the keeper latency. A strategy is "safe" when the
// attacker's infrastructure-EV per $1M is at or below `tolerancePerMillion` (default $0, i.e. no positive EV).
//
//   node src/sensitivity.mjs            # the lever sweeps + the recommended parameter set
//   HOURS=48 SEEDS=40 node src/sensitivity.mjs

import { writeFileSync } from "node:fs";
import { makeRng } from "./rng.mjs";
import { makeSim, buildPathFor, defaultLevers } from "./engine.mjs";
import { STRATEGIES } from "./strategies/index.mjs";
import { MARKETS } from "./venue.mjs";
import { attackerPerMillion, vaultPerMillion } from "./stats.mjs";

const PATHS = new Map(); // ${feed}:${seed} -> path, reused across every evaluation (one vol, one model)
const seedFor = (s) => makeRng(`dry-powder-sens:${s}`).int(2 ** 31);
function pathFor(feed, s) {
  const key = `${feed}:${s}`;
  if (!PATHS.has(key)) PATHS.set(key, buildPathFor(feed, seedFor(s), { hours: HOURS, volMultiplier: VOL }));
  return PATHS.get(key);
}

const HOURS = Number(process.env.HOURS ?? 48);
const SEEDS = Number(process.env.SEEDS ?? 24);
const VOL = Number(process.env.VOL ?? 2); // sweep on the volatile day: the binding case for the farm
const TOL = Number(process.env.TOL ?? 0);
const OUT = process.env.OUT ?? new URL("../../.." + "/readiness/quant/sensitivity.json", import.meta.url).pathname;

function evOf(strategy, market, params, leverOverrides) {
  const levers = { ...defaultLevers(), ...leverOverrides };
  const feed = MARKETS[market].feed;
  let rounds = [];
  for (let s = 0; s < SEEDS; s += 1) {
    const sim = makeSim({ marketName: market, seed: seedFor(s), hours: HOURS, volMultiplier: VOL, levers, prebuiltPath: pathFor(feed, s) });
    rounds = rounds.concat(STRATEGIES[strategy](sim, params));
  }
  return { atkEv: attackerPerMillion(rounds, { infra: true }), vault: vaultPerMillion(rounds), rounds: rounds.length };
}

/** A one-at-a-time sweep of each lever for the two binding strategies (hedged pairs and momentum) on BTC/ETH Turbo. */
function sweeps() {
  const base = { market: "BTC-USD-TURBO", leverage: 5000, openTopBand: true, guardEnabled: false };
  const out = {};
  const record = (name, variants) => {
    out[name] = variants.map(({ label, levers, params }) => {
      const r = evOf("hedged-pairs", base.market, { leverage: base.leverage, everySeconds: 45, ...(params ?? {}) }, { openTopBand: true, guardEnabled: false, ...levers });
      return { label, ...round(r) };
    });
  };
  // Minimum hold.
  record("minHold", [0, 5, 10, 30, 60].map((h) => ({ label: `${h}s`, levers: { minHoldOverrideS: h } })));
  // Profit share.
  record("profitShare", [2000, 3000, 4200, 5000].map((s) => ({ label: `${s / 100}%`, levers: { profitShareBps: s } })));
  // Extra share on a quick close (<60 s).
  record("quickCloseExtraShare", [0, 1000, 2000, 3000].map((s) => ({ label: `+${s / 100}%<60s`, levers: { extraShareBpsQuickClose: s } })));
  // A spread on quick closes.
  record("quickCloseSpread", [0, 1, 2, 5].map((b) => ({ label: `${b}bp<60s`, levers: { quickCloseSpreadBps: b } })));
  // Leverage cap.
  record("leverageCap", [5000, 3000, 2000, 1000].map((l) => ({ label: `${l}x`, levers: { maxLeverage: l } })));
  // Keeper latency multiplier (slower keeper = bigger overshoot = worse for the vault).
  record("keeperLatency", [0.5, 1, 2, 4].map((m) => ({ label: `${m}x`, levers: { keeperLatencyMult: m } })));
  // Guard on/off.
  record("guard", [{ label: "off", levers: { guardEnabled: false } }, { label: "on", levers: { guardEnabled: true } }]);
  return out;
}

const round = (r) => ({ attackerEvPerMillion: Math.round(r.atkEv * 100) / 100, vaultPerMillion: Math.round(r.vault * 100) / 100, rounds: r.rounds });

/**
 * Checks whether a candidate parameter set keeps every strategy's attacker-EV at or below the tolerance, across the
 * Turbo markets and leverages. Returns the per-strategy EVs and a verdict.
 */
function evaluateParamSet(levers, { label }) {
  const checks = [];
  const turbo = ["BTC-USD-TURBO", "ETH-USD-TURBO"];
  for (const m of turbo) {
    for (const lev of levers.openTopBand ? [1000, 2000, 5000] : [1000, 2000]) {
      checks.push({ strategy: "hedged-pairs", market: m, params: { leverage: lev, everySeconds: 45 }, lev });
      checks.push({ strategy: "momentum", market: m, params: { leverage: lev }, lev });
    }
    checks.push({ strategy: "referral-sybil", market: m, params: { leverage: 1000 }, lev: 1000 });
    checks.push({ strategy: "cancel-replace", market: m, params: { leverage: 2000 }, lev: 2000 });
  }
  checks.push({ strategy: "feed-push", market: "XAU-USD-TURBO", params: {}, lev: 2500 });
  const rows = checks.map((c) => {
    const r = evOf(c.strategy, c.market, c.params, levers);
    return { strategy: c.strategy, market: c.market, leverage: c.lev, attackerEvPerMillion: Math.round(r.atkEv * 100) / 100, vaultPerMillion: Math.round(r.vault * 100) / 100 };
  });
  const worst = rows.reduce((a, b) => (b.attackerEvPerMillion > a.attackerEvPerMillion ? b : a), rows[0]);
  return { label, levers, safe: worst.attackerEvPerMillion <= TOL, worst, rows };
}

function main() {
  const started = Date.now();
  const sweepOut = sweeps();
  // Candidate parameter sets, from the launch config outward.
  const candidates = [
    { label: "launch (2000x cap, bands as deployed, guard on)", levers: { openTopBand: false, guardEnabled: true } },
    { label: "launch + top bands open (3000x/5000x)", levers: { openTopBand: true, guardEnabled: true } },
    { label: "top bands open, guard off (worst case)", levers: { openTopBand: true, guardEnabled: false } },
    { label: "top bands open + 2 bp spread on <60 s closes", levers: { openTopBand: true, guardEnabled: true, quickCloseSpreadBps: 2 } },
    { label: "top bands open + 10 s min hold everywhere", levers: { openTopBand: true, guardEnabled: true, minHoldOverrideS: 10 } },
  ];
  const paramSets = candidates.map((c) => evaluateParamSet({ ...defaultLevers(), ...c.levers }, c));
  const out = { generatedAt: new Date().toISOString(), config: { hours: HOURS, seeds: SEEDS, volMultiplier: VOL, tolerancePerMillion: TOL }, sweeps: sweepOut, parameterSets: paramSets, elapsedS: Math.round((Date.now() - started) / 1000) };
  writeFileSync(OUT, JSON.stringify(out, null, 2));
  for (const p of paramSets) console.log(`${p.safe ? "SAFE " : "UNSAFE"}  ${p.label.padEnd(48)} worst: ${p.worst.strategy} ${p.worst.market} ${p.worst.leverage}x atkEV ${p.worst.attackerEvPerMillion}/$1M`);
  console.log(`\nwrote ${OUT} (${out.elapsedS}s)`);
}

main();
