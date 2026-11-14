// Synthetic price paths. This container cannot reach any exchange, Pyth or Hyperliquid (BRIEF.md), so prices are
// generated from calibrated models, never from live data. Two efficient-price models are offered, both with
// volatility clustering, and both anchored to the testnet keeper's measured 1 s volatility (sim/src/calibration.json):
//
//   - "studentt": GARCH(1,1) conditional variance with standardised Student-t shocks (heavy tails). Crypto log
//     returns are fat-tailed (degrees of freedom ~3-5) and show strong volatility clustering (GARCH alpha+beta
//     near 1); see the sources cited in flow.md.
//   - "jump": Merton jump-diffusion (a diffusion plus compound-Poisson jumps) over the same GARCH variance, for
//     discontinuous moves.
//
// On top of the efficient mid, three venues each add independent microstructure noise; the oracle is their median
// (as the contract computes it, keeper/src/sources.mjs makeMedianSource), and a "fast venue" leads the oracle by a
// configurable lag so a latency bot can see where the oracle is about to print. Stress scenarios overlay
// deterministic piecewise moves (sim/src/scenarios.mjs).

const SECONDS_PER_YEAR = 365.25 * 86_400;

/**
 * Per-market model parameters. `sigma1sBp` (efficient 1 s vol in bp) is taken from the keeper's measured
 * `noise.<feed>.sigma1sBp`; `annualVol` is the guard's normal-day figure where it has one. `nu` (Student-t
 * degrees of freedom), the GARCH persistence and the jump parameters come from the literature on the asset class
 * (cited in flow.md) and are deliberately conservative (fatter tails, more clustering make the vault's job harder).
 */
export const MARKET_PARAMS = {
  BTC: { sigma1sBp: 1.429, annualVol: 0.5, nu: 4, garch: { alpha: 0.08, beta: 0.90 }, jump: { perYear: 2000, meanBp: 0, sdBp: 25 }, venueNoiseBp: 0.35 },
  ETH: { sigma1sBp: 1.62, annualVol: 0.65, nu: 4, garch: { alpha: 0.09, beta: 0.89 }, jump: { perYear: 2600, meanBp: 0, sdBp: 30 }, venueNoiseBp: 0.4 },
  SOL: { sigma1sBp: 1.974, annualVol: 0.9, nu: 3.5, garch: { alpha: 0.10, beta: 0.88 }, jump: { perYear: 3200, meanBp: 0, sdBp: 40 }, venueNoiseBp: 0.5 },
  EUR: { sigma1sBp: 0.053, annualVol: 0.07, nu: 5, garch: { alpha: 0.05, beta: 0.93 }, jump: { perYear: 300, meanBp: 0, sdBp: 3 }, venueNoiseBp: 0.03 },
  JPY: { sigma1sBp: 0.491, annualVol: 0.10, nu: 5, garch: { alpha: 0.05, beta: 0.93 }, jump: { perYear: 400, meanBp: 0, sdBp: 8 }, venueNoiseBp: 0.08, singleVenue: true },
  XAU: { sigma1sBp: 0.145, annualVol: 0.15, nu: 5, garch: { alpha: 0.06, beta: 0.92 }, jump: { perYear: 500, meanBp: 0, sdBp: 6 }, venueNoiseBp: 0.1, thinFeed: true },
};

/** Reference spot for each asset, so prices and fills read like the real thing. */
export const REFERENCE_PRICE = { BTC: 100_000, ETH: 3_500, SOL: 180, EUR: 1.08, JPY: 0.0065, XAU: 2_650 };

const median3 = (a, b, c) => Math.max(Math.min(a, b), Math.min(Math.max(a, b), c));

/**
 * Builds a price path for one market over `seconds` of simulated time at `tickMs` resolution.
 *
 * @returns an object with:
 *   - n, tickMs, seconds
 *   - mid(i): the efficient mid at tick i (float)
 *   - oracle(i): the oracle mid at tick i = median of three noisy venues (what the engine prices from)
 *   - oracleBand(i): { bid, ask, mid } the engine's band (half-spread = max venue half-spread, floored at 1 bp)
 *   - fast(i): the fast venue's mid, which leads the oracle by `fastLeadMs`
 *   - sigmaBpAt(i): the realised conditional 1 s vol in bp at tick i (for the guard and diagnostics)
 */
export function buildPath({
  market = "BTC",
  seconds = 48 * 3600,
  tickMs = 250,
  rng,
  model = "studentt",
  volMultiplier = 1,
  fastLeadMs = 150,
  params = MARKET_PARAMS[market],
  scenario = null,
}) {
  if (!params) throw new Error(`no parameters for market ${market}`);
  const ticksPerSecond = Math.round(1000 / tickMs);
  const n = Math.round(seconds * ticksPerSecond);
  const ref = REFERENCE_PRICE[market] ?? 1;

  // Per-tick efficient vol. The ordinary-day baseline is the guard's normal-day annual vol (keeper/src/guard.mjs
  // NORMAL_VOL), converted to a per-second sd and then to a per-tick sd (vol scales with sqrt(time)). This is the
  // reference the band pricing and the volatility guard use, so vhat sits near 1 on an ordinary day and clusters
  // above the guard's theta=2 during spikes. The measured `sigma1sBp` (calibration.json) came from a window the
  // guard had tripped (vhat ~2.5), i.e. a ~1.5x day, and is kept only as a cross-check. `volMultiplier` scales the
  // whole day (2 = the SECURITY model's "day twice as volatile"). GARCH clusters it around that baseline.
  const annualVol = (params.annualVol ?? 0.5) * volMultiplier;
  const sigmaPerSec = annualVol / Math.sqrt(SECONDS_PER_YEAR);
  const baseTickVar = (sigmaPerSec * Math.sqrt(tickMs / 1000)) ** 2;
  const { alpha, beta } = params.garch;
  const omega = baseTickVar * (1 - alpha - beta); // long-run variance = baseTickVar
  const jumpPerTick = (params.jump.perYear * (tickMs / 1000)) / SECONDS_PER_YEAR;

  const mids = new Float64Array(n);
  const sigmaBp = new Float64Array(n);
  let logPrice = Math.log(ref);
  let variance = baseTickVar;
  const noiseRng = rng.fork(0x56e); // venue + jump noise, independent of the efficient shocks but seed-derived

  for (let i = 0; i < n; i += 1) {
    const sd = Math.sqrt(variance);
    const shock = model === "jump" || model === "jumpdiffusion" ? rng.normal() : rng.studentT(params.nu);
    let r = sd * shock;
    // Jumps (both models can carry them; "studentt" leaves jumpPerTick effectively rare-tail via nu, but we still
    // allow explicit jumps so the stress scenarios and the heavy tail are not conflated).
    if (model === "jump" || model === "jumpdiffusion") {
      if (noiseRng.uniform() < jumpPerTick) r += (params.jump.meanBp + params.jump.sdBp * noiseRng.normal()) * 1e-4;
    }
    logPrice += r;
    mids[i] = Math.exp(logPrice);
    sigmaBp[i] = (sd / Math.sqrt(tickMs / 1000)) * 1e4; // back to a 1 s figure in bp
    // GARCH update for the next tick.
    variance = omega + alpha * r * r + beta * variance;
  }

  // Deterministic scenario overlay: a multiplicative path applied on top of the stochastic mid.
  let overlay = null;
  if (scenario) overlay = scenarioOverlay(scenario, n, ticksPerSecond);
  const midAt = overlay ? (i) => mids[i] * overlay[i] : (i) => mids[i];

  // Venue noise: three independent streams. The oracle is their median; the measured median noise for BTC/ETH is
  // ~0, so per-venue noise is small (MARKET_PARAMS.venueNoiseBp) and the median removes most of it. Precomputed once
  // per tick so the oracle price for a tick is stable and O(1) to read (not redrawn on every access).
  const venueNoise = params.venueNoiseBp * 1e-4;
  const halfFrac = Math.max(1e-4, venueNoise); // the band half-spread fraction, floored at 1 bp (quoteToPrice)
  const nVenues = params.singleVenue ? 1 : params.thinFeed ? 2 : 3;
  const vRng = [noiseRng.fork(1), noiseRng.fork(2), noiseRng.fork(3)];
  const leadTicks = Math.max(0, Math.round((fastLeadMs / 1000) * ticksPerSecond));

  const oracleMid = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    const base = midAt(i);
    if (nVenues === 1) oracleMid[i] = base * (1 + venueNoise * vRng[0].normal());
    else if (nVenues === 2) oracleMid[i] = base * (1 + venueNoise * ((vRng[0].normal() + vRng[1].normal()) / 2));
    else oracleMid[i] = median3(base * (1 + venueNoise * vRng[0].normal()), base * (1 + venueNoise * vRng[1].normal()), base * (1 + venueNoise * vRng[2].normal()));
  }
  const clamp = (i) => (i < 0 ? 0 : i >= n ? n - 1 : i);

  return {
    market,
    n,
    tickMs,
    ticksPerSecond,
    seconds,
    reference: ref,
    mid: midAt,
    sigmaBpAt: (i) => sigmaBp[clamp(i)],
    /** The oracle mid: median of the venues (one venue where only one lists it). Precomputed, stable, O(1). */
    oracle: (i) => oracleMid[clamp(i)],
    /** The engine's price band for the oracle at tick i: half-spread floored at 1 bp (keeper/src/feeds.mjs). */
    oracleBand(i) {
      const mid = oracleMid[clamp(i)];
      const half = mid * halfFrac;
      return { bid: mid - half, ask: mid + half, mid };
    },
    /** The fast venue's mid: the efficient price `fastLeadMs` ahead, i.e. where the oracle is heading. */
    fast: (i) => midAt(clamp(i + leadTicks)),
    leadTicks,
  };
}

/**
 * Turns a scenario's piecewise moves into a multiplicative overlay array of length `n`. Each move is a fractional
 * change applied linearly (in log space) over its duration; between and after moves the overlay holds flat. The
 * stochastic mid still runs underneath, so a scenario is a shock on top of ordinary volatility, not a replacement.
 */
export function scenarioOverlay(scenario, n, ticksPerSecond) {
  const overlay = new Float64Array(n).fill(1);
  let cursor = Math.round((scenario.startSeconds ?? 0) * ticksPerSecond);
  let level = 0; // cumulative log move
  for (let t = 0; t < cursor && t < n; t += 1) overlay[t] = 1;
  for (const move of scenario.moves ?? []) {
    const durTicks = Math.max(1, Math.round((move.durationSeconds ?? 1) * ticksPerSecond));
    const target = level + Math.log(1 + (move.movePct ?? 0) / 100);
    for (let k = 0; k < durTicks && cursor < n; k += 1, cursor += 1) {
      const frac = (k + 1) / durTicks;
      overlay[cursor] = Math.exp(level + (target - level) * frac);
    }
    level = target;
    const holdTicks = Math.max(0, Math.round((move.holdSeconds ?? 0) * ticksPerSecond));
    for (let k = 0; k < holdTicks && cursor < n; k += 1, cursor += 1) overlay[cursor] = Math.exp(level);
  }
  for (let t = cursor; t < n; t += 1) overlay[t] = Math.exp(level);
  return overlay;
}
