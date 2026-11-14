// Runs the whole red team and writes results.json: vault profit per $1M traded, by strategy and by market, with
// bootstrap 95% CIs over many seeds of 48 h paths, plus the attacker's expected value. Deterministic given the
// seeds. Env: HOURS (48), SEEDS (40), MODEL (studentt|jump), VOL (1 = ordinary day, 2 = the SECURITY volatile day),
// OUT (results.json path).
//
//   node src/run.mjs                 # the default matrix
//   HOURS=48 SEEDS=60 node src/run.mjs

import { writeFileSync } from "node:fs";
import { makeRng } from "./rng.mjs";
import { makeSim, buildPathFor, defaultLevers } from "./engine.mjs";
import { STRATEGIES, } from "./strategies/index.mjs";
import { MARKETS } from "./venue.mjs";
import { bootstrapVaultPerMillion, vaultPerMillion, attackerPerMillion, summarize } from "./stats.mjs";
import { loadScenarios } from "./scenarios.mjs";

const HOURS = Number(process.env.HOURS ?? 48);
const SEEDS = Number(process.env.SEEDS ?? 40);
const MODEL = process.env.MODEL ?? "studentt";
const VOL = Number(process.env.VOL ?? 1);
const OUT = process.env.OUT ?? new URL("../../.." + "/readiness/quant/results.json", import.meta.url).pathname;

/** The cases the matrix covers: (strategy, market, leverage, extra levers/params). */
function cases() {
  const out = [];
  const turbo = ["BTC-USD-TURBO", "ETH-USD-TURBO"];
  // Hedged pairs: the farm, at each launch and gated band.
  for (const m of turbo) {
    for (const [lev, top] of [[1000, false], [2000, false], [3000, true], [5000, true]]) {
      out.push({ strategy: "hedged-pairs", market: m, leverage: lev, levers: { openTopBand: top, guardEnabled: false }, params: { leverage: lev, everySeconds: 45 } });
    }
  }
  out.push({ strategy: "hedged-pairs", market: "EUR-USD-TURBO", leverage: 5000, params: { leverage: 5000, everySeconds: 45 } });
  out.push({ strategy: "hedged-pairs", market: "XAU-USD-TURBO", leverage: 2500, params: { leverage: 2500, everySeconds: 45 } });
  // Momentum at 1000x / 2000x / 5000x.
  for (const m of turbo) {
    for (const [lev, top] of [[1000, false], [2000, false], [5000, true]]) {
      out.push({ strategy: "momentum", market: m, leverage: lev, levers: { openTopBand: top }, params: { leverage: lev } });
    }
  }
  // Latency arbitrage: the direct stale-price path (Standard) and the defended keeper-order path (Turbo).
  out.push({ strategy: "latency-arb", market: "BTC-USD", leverage: 100, params: { mode: "direct", leverage: 100 } });
  out.push({ strategy: "latency-arb", market: "ETH-USD", leverage: 100, params: { mode: "direct", leverage: 100 } });
  out.push({ strategy: "latency-arb", market: "BTC-USD-TURBO", leverage: 2000, params: { mode: "order", leverage: 2000 } });
  // Referral + DRY Sybil.
  for (const m of turbo) out.push({ strategy: "referral-sybil", market: m, leverage: 1000, params: { leverage: 1000 } });
  // Cancel-and-replace optionality.
  out.push({ strategy: "cancel-replace", market: "BTC-USD-TURBO", leverage: 2000, params: { leverage: 2000 } });
  // Feed push on the thin feeds.
  out.push({ strategy: "feed-push", market: "XAU-USD-TURBO", leverage: 2500, params: {} });
  out.push({ strategy: "feed-push", market: "EUR-USD-TURBO", leverage: 5000, params: {} });
  // Group by feed so the per-(feed, seed) path cache serves contiguous cases and can be cleared between feeds.
  return out.sort((a, b) => MARKETS[a.market].feed.localeCompare(MARKETS[b.market].feed));
}

// One seed per index, shared across every case (so the same seed means the same market across strategies).
const seedFor = (s) => makeRng(`dry-powder-redteam:${s}`).int(2 ** 31);

/**
 * Runs one case over SEEDS paths and returns the aggregated result with a bootstrap CI. `pathCache` maps
 * `${feed}:${seed}` to a prebuilt path so the ~10 cases on a feed share one path build per seed.
 */
function runCase(c, { scenario = null, pathCache = null } = {}) {
  const levers = { ...defaultLevers(), ...(c.levers ?? {}) };
  const feed = MARKETS[c.market].feed;
  let rounds = [];
  for (let s = 0; s < SEEDS; s += 1) {
    const seed = seedFor(s);
    const key = `${feed}:${seed}`;
    let prebuiltPath = pathCache?.get(key) ?? null;
    if (!prebuiltPath && !scenario) {
      prebuiltPath = buildPathFor(feed, seed, { hours: HOURS, model: MODEL, volMultiplier: VOL });
      pathCache?.set(key, prebuiltPath);
    }
    const sim = makeSim({ marketName: c.market, seed, hours: HOURS, model: MODEL, volMultiplier: VOL, levers, scenario, prebuiltPath });
    rounds = rounds.concat(STRATEGIES[c.strategy](sim, c.params));
  }
  const boot = bootstrapVaultPerMillion(rounds, { seed: 7 });
  const atk = attackerPerMillion(rounds, { infra: true });
  const atkRetail = attackerPerMillion(rounds, { infra: false });
  const s = summarize(rounds);
  const dryPerM = s.notionalUsd > 0 ? (s.dryTokens / s.notionalUsd) * 1e6 : 0;
  return {
    strategy: c.strategy, market: c.market, leverage: c.leverage,
    vaultPerMillion: round2(boot.point), ci95: [round2(boot.lo), round2(boot.hi)],
    attackerEvPerMillion_infra: round2(atk), attackerEvPerMillion_retail: round2(atkRetail),
    rounds: s.rounds, notionalUsdM: round2(s.notionalUsd / 1e6),
    liquidations: s.liquidations, dryTokensPerMillion: round2(dryPerM),
    attackerCostUsd: round2(sumField(rounds, "attackerCostUsd")),
    note: c.strategy === "feed-push" ? `avg push ${round2(avgField(rounds, "pushBps"))} bp; book-impact cost is external to the vault` : undefined,
  };
}

const round2 = (x) => (x == null ? null : Math.round(x * 100) / 100);
const sumField = (rs, f) => rs.reduce((a, r) => a + (r[f] ?? 0), 0);
const avgField = (rs, f) => (rs.length ? sumField(rs, f) / rs.length : 0);

function main() {
  const started = Date.now();
  const scenarios = loadScenarios();
  const pathCache = new Map(); // ${feed}:${seed} -> path, shared across cases; cleared between feeds to cap memory
  const results = [];
  let lastFeed = null;
  for (const c of cases()) {
    const feed = MARKETS[c.market].feed;
    if (feed !== lastFeed) { pathCache.clear(); lastFeed = feed; } // free the previous feed's paths
    const r = runCase(c, { pathCache });
    results.push(r);
    console.log(`${c.strategy.padEnd(15)} ${c.market.padEnd(15)} ${String(c.leverage).padStart(5)}x  vault/$1M ${String(r.vaultPerMillion).padStart(9)}  CI[${r.ci95[0]}, ${r.ci95[1]}]  atkEV ${String(r.attackerEvPerMillion_infra).padStart(9)}  rounds ${r.rounds}`);
  }
  // Scenario stress: each scenario run on its own market (hedged pairs, the worst case).
  const scenarioResults = [];
  for (const sc of scenarios) {
    const lev = sc.market.includes("TURBO") ? 2000 : 1000;
    const r = runCase({ strategy: "hedged-pairs", market: sc.market, leverage: lev, levers: { guardEnabled: true }, params: { leverage: lev, everySeconds: 30 } }, { scenario: sc });
    scenarioResults.push({ scenario: sc.name, frequencyPerYear: sc.frequencyPerYear, source: sc.source, ...r });
    console.log(`scenario ${sc.name.padEnd(22)} ${sc.market.padEnd(15)} vault/$1M ${String(r.vaultPerMillion).padStart(9)} CI[${r.ci95[0]}, ${r.ci95[1]}]`);
  }
  const out = {
    generatedAt: new Date().toISOString(),
    config: { hours: HOURS, seeds: SEEDS, model: MODEL, volMultiplier: VOL, metric: "vault profit (HouseVault.totalHouseBalance change) per $1,000,000 of notional traded, USD" },
    calibration: "sim/src/calibration.json (status/keeper.json noise + documented Arc keeper latency)",
    results,
    scenarios: scenarioResults,
    elapsedS: Math.round((Date.now() - started) / 1000),
  };
  writeFileSync(OUT, JSON.stringify(out, null, 2));
  console.log(`\nwrote ${OUT} (${results.length} cases, ${scenarioResults.length} scenarios, ${out.elapsedS}s)`);
}

main();
