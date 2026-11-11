/**
 * Trading sessions, for the session check (a reminder every N minutes of active trading with the session's net
 * result) and for "time spent" in the weekly review.
 *
 * Active trading: the app is in front of you and you either hold a position or traded in the last SESSION_GAP.
 * Only that time counts, in steps of at most MAX_STEP (a laptop that slept does not add an hour). A session ends
 * after SESSION_GAP without active trading.
 *
 * Pure: no app modules, so `node --test` can import it directly. Times are unix seconds.
 */

export const SESSION_GAP = 30 * 60;
export const MAX_STEP = 60;

export type SessionState = {
  /** When the session started. */
  start: number;
  /** The last tick that counted as active. */
  last: number;
  /** Seconds of active trading so far. */
  active: number;
  /** `active` when the last check was shown (0: none yet). */
  checkedAt: number;
};

export type SessionRecord = { start: number; end: number; active: number };

export type SessionTick = {
  now: number;
  visible: boolean;
  hasPositions: boolean;
  /** The latest trading event of the account (open, close, order, …), or null. */
  lastTradeAt: number | null;
  /** Seconds of active trading between checks; 0 turns the check off. */
  interval: number;
};

export type SessionStep = {
  state: SessionState | null;
  /** A session that just ended, to be recorded. */
  ended: SessionRecord | null;
  /** A session check is due now. */
  due: boolean;
};

const recordOf = (s: SessionState): SessionRecord => ({ start: s.start, end: s.last, active: Math.round(s.active) });

/** Advances the session by one tick. */
export function tickSession(state: SessionState | null, t: SessionTick): SessionStep {
  const recent = t.lastTradeAt !== null && t.now - t.lastTradeAt < SESSION_GAP;
  const activeNow = t.visible && (t.hasPositions || recent);
  let ended: SessionRecord | null = null;
  let next = state;

  // Too long without active trading (or with the app closed): the session is over.
  if (next && t.now - next.last > SESSION_GAP) {
    ended = next.active > 0 ? recordOf(next) : null;
    next = null;
  }
  if (!activeNow) return { state: next, ended, due: false };
  if (!next) {
    // A session starts with active trading: at the trade that started it (so its fees count in the session's
    // result), or now for a position held while the app is open.
    const start = recent ? Math.min(t.now, t.lastTradeAt!) : t.now;
    return { state: { start, last: t.now, active: 0, checkedAt: 0 }, ended, due: false };
  }
  const step = Math.max(0, Math.min(MAX_STEP, t.now - next.last));
  next = { ...next, last: t.now, active: next.active + step };
  const due = t.interval > 0 && next.active - next.checkedAt >= t.interval;
  return { state: next, ended, due };
}

/** The check was shown: the next one comes after another `interval` of active trading. */
export function markChecked(state: SessionState): SessionState {
  return { ...state, checkedAt: state.active };
}

/** Active seconds of recorded sessions that started in [from, to). */
export function activeBetween(records: readonly SessionRecord[], from: number, to: number, current?: SessionState | null): number {
  let total = 0;
  for (const r of records) if (r.start >= from && r.start < to) total += r.active;
  if (current && current.start >= from && current.start < to) total += Math.round(current.active);
  return total;
}

/** Keeps the records of the last `keepSeconds` (default 120 days), at most `max`, oldest dropped first. */
export function pruneSessions(records: readonly SessionRecord[], now: number, keepSeconds = 120 * 86_400, max = 400): SessionRecord[] {
  return records.filter((r) => r.end >= now - keepSeconds).slice(-max);
}
