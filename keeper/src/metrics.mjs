// What /health reports about the keeper's speed: crossing-to-execution latency over a sliding window, and event
// rates per minute.

/** Nearest-rank percentile of an ascending array (`p` in 0..1), or null for an empty one. */
export function percentile(sorted, p) {
  if (sorted.length === 0) return null;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))];
}

/**
 * Latency samples by kind ("liquidation", "fill") over the last `windowMs`. A sample is the time from the moment the
 * keeper first saw a trigger crossed (a price update through a liquidation price or an order's trigger, or an order
 * that was marketable when it appeared) to the moment it saw the transaction's receipt, and the part of it until
 * the transaction was broadcast.
 */
export function makeLatency({ windowMs = 3_600_000, now = Date.now } = {}) {
  const samples = new Map(); // kind -> [{ at, ms, sendMs }]
  const prune = (list, t) => {
    let i = 0;
    while (i < list.length && t - list[i].at > windowMs) i += 1;
    if (i) list.splice(0, i);
  };
  return {
    record(kind, ms, sendMs = null) {
      if (!samples.has(kind)) samples.set(kind, []);
      const list = samples.get(kind);
      const t = now();
      list.push({ at: t, ms: Math.max(0, Math.round(ms)), sendMs: sendMs === null ? null : Math.max(0, Math.round(sendMs)) });
      prune(list, t);
    },
    /** { n, p50Ms, p95Ms, maxMs, sendP50Ms, sendP95Ms } for one kind, or for all kinds together, over the window or
     *  the last `withinMs` of it. */
    summary(kind, withinMs = windowMs) {
      const t = now();
      for (const list of samples.values()) prune(list, t);
      const list = (kind ? (samples.get(kind) ?? []) : [...samples.values()].flat()).filter((s) => t - s.at <= withinMs);
      const ms = list.map((s) => s.ms).sort((a, b) => a - b);
      const send = list.map((s) => s.sendMs).filter((x) => x !== null).sort((a, b) => a - b);
      return { n: ms.length, p50Ms: percentile(ms, 0.5), p95Ms: percentile(ms, 0.95), maxMs: ms.length ? ms[ms.length - 1] : null, sendP50Ms: percentile(send, 0.5), sendP95Ms: percentile(send, 0.95) };
    },
  };
}

/**
 * Microstructure noise of the median, per feed, from 1 s samples over the last `windowS` (an hour). With observed
 * 1 s log moves r = (efficient move) + (noise_t - noise_t-1), noise iid with variance eta^2:
 *  - lag-1 autocovariance: cov(r_t, r_t-1) = -eta^2, so eta = sqrt(-cov) (`etaAcBp`);
 *  - 1 s against 60 s moves: var(r_1s) = sigma^2 + 2 eta^2 and var(r_60s) = 60 sigma^2 + 2 eta^2, so
 *    eta^2 = (60 var(r_1s) - var(r_60s)) / 118 (`etaSigBp`), and the efficient 1 s vol sigma (`sigma1sBp`).
 * 60 s moves are overlapping sums of 1 s moves that span no gap. `sd1sBp` is the plain deviation of 1 s moves.
 * Samples more than 1.5 s apart (or under 0.5 s) break the series: a gap is never a move.
 */
export function makeNoiseMeter({ windowS = 3_600, longS = 60 } = {}) {
  const series = new Map(); // key -> { r: number[] (NaN at gaps), last }
  const of = (key) => {
    if (!series.has(key)) series.set(key, { r: [], last: null });
    return series.get(key);
  };
  return {
    sample(key, price, t) {
      const s = of(key);
      if (!(price > 0)) {
        if (s.last) s.r.push(NaN);
        s.last = null;
        return;
      }
      if (s.last && t - s.last.t < 500) return;
      if (s.last && t - s.last.t <= 1_500) s.r.push(Math.log(price / s.last.price));
      else if (s.last) s.r.push(NaN);
      s.last = { price, t };
      if (s.r.length > windowS) s.r.splice(0, s.r.length - windowS);
    },
    estimate(key) {
      const r = series.get(key)?.r ?? [];
      const ok = r.filter((x) => !Number.isNaN(x));
      const n = ok.length;
      if (n < 30) return { n, sd1sBp: null, etaAcBp: null, etaSigBp: null, sigma1sBp: null };
      const mean = ok.reduce((a, b) => a + b, 0) / n;
      const var1 = ok.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1);
      let cov = 0;
      let pairs = 0;
      for (let i = 1; i < r.length; i += 1) {
        if (Number.isNaN(r[i]) || Number.isNaN(r[i - 1])) continue;
        cov += (r[i] - mean) * (r[i - 1] - mean);
        pairs += 1;
      }
      cov = pairs > 1 ? cov / (pairs - 1) : 0;
      const sums = [];
      let acc = 0;
      let run = 0;
      for (let i = 0; i < r.length; i += 1) {
        if (Number.isNaN(r[i])) {
          acc = 0;
          run = 0;
          continue;
        }
        acc += r[i];
        run += 1;
        if (run > longS) acc -= r[i - longS];
        if (run >= longS) sums.push(acc);
      }
      const bp = (x) => (x === null ? null : Number((Math.sqrt(Math.max(0, x)) * 1e4).toFixed(3)));
      let etaSig = null;
      let sigma = null;
      if (sums.length >= 30) {
        const m60 = sums.reduce((a, b) => a + b, 0) / sums.length;
        const var60 = sums.reduce((a, b) => a + (b - m60) ** 2, 0) / (sums.length - 1);
        etaSig = (longS * var1 - var60) / (2 * (longS - 1));
        sigma = (var60 - var1) / (longS - 1);
      }
      return { n, sd1sBp: bp(var1), etaAcBp: bp(-cov), etaSigBp: bp(etaSig), sigma1sBp: bp(sigma) };
    },
  };
}

/** Counts events over the last `windowMs` (a minute by default: "per minute"). */
export function makeRate({ windowMs = 60_000, now = Date.now } = {}) {
  const hits = [];
  const prune = (t) => {
    let i = 0;
    while (i < hits.length && t - hits[i] > windowMs) i += 1;
    if (i) hits.splice(0, i);
  };
  return {
    hit() {
      const t = now();
      hits.push(t);
      prune(t);
    },
    count() {
      prune(now());
      return hits.length;
    },
  };
}
