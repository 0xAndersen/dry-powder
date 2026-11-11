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
    /** { n, p50Ms, p95Ms, maxMs, sendP50Ms, sendP95Ms } for one kind, or for all kinds together. */
    summary(kind) {
      const t = now();
      for (const list of samples.values()) prune(list, t);
      const list = kind ? (samples.get(kind) ?? []) : [...samples.values()].flat();
      const ms = list.map((s) => s.ms).sort((a, b) => a - b);
      const send = list.map((s) => s.sendMs).filter((x) => x !== null).sort((a, b) => a - b);
      return { n: ms.length, p50Ms: percentile(ms, 0.5), p95Ms: percentile(ms, 0.95), maxMs: ms.length ? ms[ms.length - 1] : null, sendP50Ms: percentile(send, 0.5), sendP95Ms: percentile(send, 0.95) };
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
