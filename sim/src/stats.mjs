// Aggregation and bootstrap confidence intervals over round-trip records. The headline metric is the vault's
// profit per $1M of notional traded; the bootstrap resamples whole rounds (the independent unit) so the interval
// reflects the real dispersion of outcomes, not a normal approximation that heavy tails would break.

import { makeRng } from "./rng.mjs";

/** Sums a field over rounds. */
const sum = (rounds, f) => rounds.reduce((a, r) => a + (r[f] ?? 0), 0);

/** Vault profit per $1M of notional for a set of rounds (0 when nothing traded). */
export function vaultPerMillion(rounds) {
  const notional = sum(rounds, "notionalUsd");
  if (notional <= 0) return 0;
  return (sum(rounds, "vaultUsd") / notional) * 1e6;
}

/**
 * Attacker expected value per $1M, from the vault's point of view negated, plus what the attacker extracts that is
 * not a vault flow. `infra` true: the attacker runs their own keeper and liquidator (execution and liquidator fees
 * net to zero) and self-refers (referral already inside vaultUsd) — the binding red-team case. `infra` false: a
 * retail attacker pays every friction to the venue. DRY is added at `dryValuePerUsd` (a claim on future staker
 * yield; 0 by default, since its cash value is speculative — reported separately in results).
 */
export function attackerPerMillion(rounds, { infra = true, dryValuePerUsd = 0 } = {}) {
  const notional = sum(rounds, "notionalUsd");
  if (notional <= 0) return 0;
  let extracted = -sum(rounds, "vaultUsd");
  if (!infra) extracted -= sum(rounds, "execFeesUsd") + sum(rounds, "liqFeesUsd");
  extracted -= sum(rounds, "attackerCostUsd"); // external costs (e.g. feed-push book impact) are always paid
  extracted += dryValuePerUsd * sum(rounds, "dryTokens");
  return (extracted / notional) * 1e6;
}

/** Nearest-rank percentile of an unsorted array. */
export function percentile(xs, p) {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil(p * s.length) - 1))];
}

/**
 * Bootstrap a 95% CI for vault-profit-per-$1M by resampling whole rounds with replacement. Returns the point
 * estimate (all rounds) and the 2.5 / 97.5 percentiles over `resamples` bootstrap draws. Deterministic given `seed`.
 */
export function bootstrapVaultPerMillion(rounds, { resamples = 2000, seed = 1, metric = vaultPerMillion, metricOpts = {}, maxSample = 20000 } = {}) {
  const point = metric(rounds, metricOpts);
  if (rounds.length < 2) return { point, lo: point, hi: point, n: rounds.length };
  const rng = makeRng(seed);
  // The point estimate uses every round; the bootstrap resamples from a representative subsample so its cost does
  // not blow up when a strategy produces hundreds of thousands of rounds (the CI on 20k rounds is already tight).
  if (rounds.length > maxSample) {
    const sub = new Array(maxSample);
    for (let i = 0; i < maxSample; i += 1) sub[i] = rounds[rng.int(rounds.length)];
    rounds = sub;
  }
  const n = rounds.length;
  const draws = new Array(resamples);
  const sample = new Array(n);
  for (let b = 0; b < resamples; b += 1) {
    for (let i = 0; i < n; i += 1) sample[i] = rounds[rng.int(n)];
    draws[b] = metric(sample, metricOpts);
  }
  return { point, lo: percentile(draws, 0.025), hi: percentile(draws, 0.975), n };
}

/** Totals a set of rounds into the fields results.json reports. */
export function summarize(rounds) {
  return {
    rounds: rounds.length,
    notionalUsd: sum(rounds, "notionalUsd"),
    vaultUsd: sum(rounds, "vaultUsd"),
    execFeesUsd: sum(rounds, "execFeesUsd"),
    liqFeesUsd: sum(rounds, "liqFeesUsd"),
    referralUsd: sum(rounds, "referralUsd"),
    dryTokens: sum(rounds, "dryTokens"),
    liquidations: sum(rounds, "liquidations"),
  };
}
