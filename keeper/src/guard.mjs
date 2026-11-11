// Volatility guard (GUARD=1). While BTC or ETH moves faster than the leverage the Turbo markets list can carry, or the
// keeper itself is too slow to act on such moves, new opens on BTC-USD-TURBO and ETH-USD-TURBO are capped at 1000x
// through the engine's guardian call. Open positions are untouched: the guard only gates new risk.
//
// Signal (the v3.3 leverage study, §6 "Volatility guard"): per feed, an EWMA (half-life 30 s) of squared 1 s moves of
// the median the keeper publishes; vhat = sqrt(EWMA - 2 eta^2) / sigma, sigma being the normal day's 1 s vol and eta
// the median's microstructure noise. It trips when vhat > 2.0 (twice the normal day) or a single 1 s move exceeds
// 6 sigma, and also when the keeper's own crossing-to-execution p95 passes 1 s, its loop stalls or the feed goes
// quiet. It clears once the signal has fallen back and a 60 s cool-down has passed. The engine's cap lasts at most an
// hour, so it is re-armed before it lapses for as long as the guard stays tripped.
//
// The study found the guard catches ~99% of the spike windows in which a 5000x band priced for the volatile day turns
// negative for the house, at ~6% false-alarm time. It is spike insurance, not a substitute for pricing the bands.

/** The engine's guardian entry points (PerpEngineExt.setLeverageGuard and clearLeverageGuard, v3.3): kept here, and
 *  only here, so their names can follow the contract. */
export const GUARD_ABI = [
  {
    type: "function",
    name: "setLeverageGuard",
    stateMutability: "nonpayable",
    inputs: [
      { name: "marketId", type: "bytes32" },
      { name: "maxLeverage", type: "uint16" },
      { name: "duration", type: "uint32" },
    ],
    outputs: [],
  },
  { type: "function", name: "clearLeverageGuard", stateMutability: "nonpayable", inputs: [{ name: "marketId", type: "bytes32" }], outputs: [] },
];
/** The longest one guardian call can cap a market (PerpEngineBase.MAX_GUARD_DURATION). */
export const MAX_GUARD_SECONDS = 3_600;
/** The engine caps a market for `duration` seconds from the block that runs the call (at least 1, at most an hour),
 *  not until a given time: the controller's `until` (chain seconds) is sent as the seconds from `chainNow` to it. */
export const guardCalls = {
  arm: (marketId, cap, until, chainNow) => ({ functionName: "setLeverageGuard", args: [marketId, cap, Math.min(MAX_GUARD_SECONDS, Math.max(1, Math.round(until - chainNow)))] }),
  clear: (marketId) => ({ functionName: "clearLeverageGuard", args: [marketId] }),
};

export const SECONDS_PER_YEAR = 365.25 * 86_400;
/** The study's normal day (annualised diffusive vol). */
export const NORMAL_VOL = { BTC: 0.5, ETH: 0.65 };

/**
 * One feed's volatility signal from 1 s samples of its median. `sample(price, tMs)` returns the 1 s log move, or
 * null when none could be measured (the first sample, or after a gap: a sample that comes 2 s or more after the last
 * one starts afresh; one less than half a second after it is ignored).
 */
export function makeVolSignal({ annualVol, etaBp = 0.5, halfLifeS = 30, theta = 2, jumpSigmas = 6 }) {
  const sigma = annualVol / Math.sqrt(SECONDS_PER_YEAR); // per second
  const eta = etaBp * 1e-4;
  const a = 1 - 0.5 ** (1 / halfLifeS);
  // A normal day's 1 s move as published: diffusion plus the noise of two samples.
  const ref = Math.sqrt(sigma ** 2 + 2 * eta ** 2);
  let ew = ref ** 2;
  let last = null;
  let move = 0;
  const vhat = () => Math.sqrt(Math.max(ew - 2 * eta ** 2, (0.2 * sigma) ** 2)) / sigma;
  return {
    sigma,
    ref,
    sample(price, t) {
      if (!(price > 0)) {
        last = null;
        return null;
      }
      if (last && t - last.t < 500) return null;
      if (!last || t - last.t >= 2_000) {
        last = { price, t };
        return null;
      }
      const r = Math.log(price / last.price);
      last = { price, t };
      ew = (1 - a) * ew + a * r * r;
      move = r;
      return r;
    },
    vhat,
    /** Whether a move `r` (log) is a jump: more than `jumpSigmas` normal 1 s moves. */
    isJump: (r) => r !== null && Math.abs(r) > jumpSigmas * ref,
    /** Hot now: vhat past theta, or `r` (the latest move) a jump. */
    hot: (r) => vhat() > theta || (r !== null && r !== undefined && Math.abs(r) > jumpSigmas * ref),
    state: () => ({ vhat: Number(vhat().toFixed(3)), lastMoveBp: Number((move * 1e4).toFixed(3)), normalMoveBp: Number((ref * 1e4).toFixed(3)), theta }),
  };
}

/**
 * Decides the guardian calls. `markets`: [{ id, symbol, feed }] (only markets listed above the cap). Each `plan()`
 * takes, per market id, the reasons it is hot right now, and returns what to send: arm (cap until `until`, chain
 * seconds) or clear. `done(action, ok)` records the outcome. At start nothing is known about the engine's state, so a
 * calm market is cleared once after the cool-down (a guard left armed by a previous run must not outlive the calm).
 */
export function makeGuardController({ cap = 1000, holdS = 3_000, rearmS = 600, cooldownS = 60, now = Date.now } = {}) {
  // One call caps a market for an hour at most: a longer hold would leave the engine's cap lapsing before re-arming.
  holdS = Math.min(holdS, MAX_GUARD_SECONDS);
  const state = new Map(); // id -> { symbol, tripped: null | boolean, until, hotAt, reasons, pending, failures, retryAt }
  const started = now();
  const of = (m) => {
    if (!state.has(m.id)) state.set(m.id, { symbol: m.symbol, tripped: null, until: 0, hotAt: null, reasons: [], pending: false, failures: 0, retryAt: 0, trips: 0 });
    return state.get(m.id);
  };
  return {
    plan({ markets, hot, chainNow }) {
      const t = now();
      const out = [];
      for (const m of markets) {
        const s = of(m);
        const reasons = hot.get(m.id) ?? [];
        if (reasons.length) {
          s.hotAt = t;
          s.reasons = reasons;
        }
        if (s.pending || t < s.retryAt) continue;
        // Hot now, or within the cool-down of the last hot moment: capped (an arm that failed is tried again).
        const recent = s.hotAt !== null && t - s.hotAt < cooldownS * 1000;
        if (reasons.length || recent) {
          if (s.tripped !== true || s.until - chainNow < rearmS) out.push({ kind: "arm", m, cap, until: chainNow + holdS, reasons: s.reasons });
        } else if (s.tripped !== false && t - (s.hotAt ?? started) >= cooldownS * 1000) out.push({ kind: "clear", m });
        if (out.length && out[out.length - 1].m === m) s.pending = true;
      }
      return out;
    },
    done(action, ok) {
      const s = of(action.m);
      s.pending = false;
      if (ok) {
        s.failures = 0;
        if (action.kind === "arm") {
          if (s.tripped !== true) s.trips += 1;
          s.tripped = true;
          s.until = action.until;
        } else {
          s.tripped = false;
          s.until = 0;
          s.reasons = [];
        }
        return;
      }
      // A clear that fails while the state is unknown most likely means nothing was armed.
      if (action.kind === "clear" && s.tripped === null) {
        s.tripped = false;
        return;
      }
      s.failures += 1;
      s.retryAt = now() + Math.min(60_000, 1_000 * 2 ** s.failures);
    },
    status() {
      const t = now();
      return Object.fromEntries(
        [...state.values()].map((s) => [s.symbol, { tripped: s.tripped, until: s.until || null, reasons: s.reasons, calmForS: Math.round((t - (s.hotAt ?? started)) / 1000), trips: s.trips, failures: s.failures }]),
      );
    },
  };
}

/**
 * The reasons each market is hot: its feed's signal (`vol`, `jump`, `feed` when its median has been missing for
 * `stallMs`), and the keeper's own speed for all of them (`latency` when the p95 over the guard's window passes
 * `latencyP95Ms` on at least `latencyMin` samples, `stall` when no fast-loop pass completed for `stallMs`).
 */
export function hotReasons({ markets, signals, lastMove, feedSeenAt, latency, lastTickAt, now, latencyP95Ms = 1_000, latencyMin = 3, stallMs = 5_000 }) {
  const shared = [];
  if (latency && latency.n >= latencyMin && latency.p95Ms > latencyP95Ms) shared.push("latency");
  if (now - lastTickAt > stallMs) shared.push("stall");
  const out = new Map();
  for (const m of markets) {
    const reasons = [...shared];
    const sig = signals.get(m.feed);
    if (sig) {
      if (sig.vhat() > sig.state().theta) reasons.push("vol");
      if (sig.isJump(lastMove.get(m.feed) ?? null)) reasons.push("jump");
    }
    if (now - (feedSeenAt.get(m.feed) ?? 0) > stallMs) reasons.push("feed");
    out.set(m.id, reasons);
  }
  return out;
}
