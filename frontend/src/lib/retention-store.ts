/**
 * Where the retention layer keeps its state, in this browser only (like the journal and the challenges):
 *
 *   dp:risk-desk:v1            the Risk Desk (retention-limits.ts). The daily loss limit, the leverage cap and the
 *                              cool-off in force stay in the app's settings (prefs.ts), which every screen already
 *                              reads; the desk keeps the margin budget, pending raises, the pause and the break.
 *   dp:retention:trades:v1     per account: each closed trade's close time, whether it carried a stop, and its net.
 *                              The process streak is counted from it, so it survives the event history's horizon.
 *   dp:retention:reviews:v1    per account: the weeks marked reviewed.
 *   dp:retention:sessions:v1   per account: the session in progress and recent sessions (time spent).
 *   dp:notify-budget:v1        today's notification budget (retention-notify.ts).
 *   dp:retention:misc:v1       the last week the Monday reminder was shown for.
 */
import type { ClosedTrade } from "./aggregate";
import { prefs, type Prefs } from "./prefs";
import { createLocalStore } from "./storage";
import { DEFAULT_LIMITS, isLooser, newDesk, effectiveLimits, reviveDesk, type Desk, type DeskLimits, type LimitKey } from "./retention-limits";
import { localDayKey, reviveBudget, takePush, type NotifyKind, type PushBudget } from "./retention-notify";
import { pruneSessions, type SessionRecord, type SessionState } from "./retention-session";
import { practisedIn, weekKey, weekStart, WEEK, type StopFacts, type WeekFacts } from "./retention-week";

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** Ledgers are per account on one deployment, like journal keys and challenge attempts. */
export function accountKeyOf(chainId: number, engine: string, address: string): string {
  return `${chainId}:${engine.toLowerCase()}:${address.toLowerCase()}`;
}

// ─────────────────────────────── The desk ───────────────────────────────

export const riskDesk = createLocalStore<Desk | null>("dp:risk-desk:v1", null, (stored) => reviveDesk(stored));

/** The value in force of a prefs-backed limit, as the app's settings hold it. */
export function prefLimits(p: Prefs): Pick<DeskLimits, "dailyLoss" | "coolOff"> {
  return { dailyLoss: p.dailyLossLimit, coolOff: p.coolOffMinutes };
}

export function prefsPatch(values: Partial<DeskLimits>): Partial<Prefs> {
  const patch: Partial<Prefs> = {};
  if ("dailyLoss" in values) patch.dailyLossLimit = values.dailyLoss ?? null;
  if ("coolOff" in values) patch.coolOffMinutes = values.coolOff ?? null;
  return patch;
}

export function writePrefs(values: Partial<DeskLimits>): void {
  const patch = prefsPatch(values);
  if (Object.keys(patch).length > 0) prefs.set((p) => ({ ...p, ...patch }));
}

const tighter = (key: LimitKey, a: number | null, b: number | null): number | null => (isLooser(key, a, b) ? a : b);

/**
 * The limits that refuse new positions now: the tighter of the desk's (pending raises that have come due included)
 * and the app's settings, so a raise written elsewhere never applies early and a due raise applies once the app has
 * synced it. Without a desk: the settings alone.
 */
export function limitsInForce(desk: Desk | null, p: Prefs, now: number): DeskLimits {
  const fromPrefs = prefLimits(p);
  if (!desk) return { ...fromPrefs, dailyMargin: null };
  const desked = effectiveLimits(desk, now);
  return {
    dailyLoss: tighter("dailyLoss", desked.dailyLoss, fromPrefs.dailyLoss),
    coolOff: tighter("coolOff", desked.coolOff, fromPrefs.coolOff),
    dailyMargin: desked.dailyMargin,
  };
}

/** Stores that only exist once someone has traded here: their presence makes this browser's trader not new. */
const HISTORY_KEYS = ["dp:journal:v1", "arc-house:alerts:v1", "dp:challenges:v1", "dp:sessions:v1", "dp-push-v1", "dp:chart-lines:v1", "dp:follows:v1"];

export function hasHistoryHere(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return HISTORY_KEYS.some((key) => {
      const raw = window.localStorage.getItem(key);
      if (raw === null) return false;
      const value: unknown = JSON.parse(raw);
      return Array.isArray(value) ? value.length > 0 : isObject(value) ? Object.keys(value).length > 0 : value !== null;
    });
  } catch {
    return false;
  }
}

/**
 * Sets the desk up once. A trader who had set limits in Settings keeps them. A new trader who starts in Simple gets
 * the limits on by default; anyone else (Advanced on the first visit, trading history in this browser or on the
 * account) starts with them off, one tap away.
 */
export function initDesk({ simple, active, now }: { simple: boolean; active: boolean; now: number }): Desk {
  const existing = riskDesk.get();
  if (existing) return existing;
  const legacy = prefLimits(prefs.get());
  const desk =
    legacy.dailyLoss !== null || legacy.coolOff !== null
      ? newDesk("migrated", now, legacy)
      : simple && !active && !hasHistoryHere()
        ? newDesk("defaults", now)
        : newDesk("off", now);
  // The desk first, then the app's settings it puts in force, so the guard sees them agree.
  riskDesk.set(desk);
  if (desk.origin === "defaults") writePrefs({ dailyLoss: DEFAULT_LIMITS.dailyLoss, coolOff: DEFAULT_LIMITS.coolOff });
  return desk;
}

// ─────────────────────────────── Closed trades ───────────────────────────────

/** s: a stop guarded it at the end; n: none did; u: unknown. n is the net (micro-units, decimal string). */
type LedgerEntry = { t: number; s: "s" | "n" | "u"; n: string };
type Ledger = Record<string, Record<string, LedgerEntry>>;

const MAX_TRADES = 3_000;
const KEEP_SECONDS = 400 * 86_400;

export const tradeLedger = createLocalStore<Ledger>("dp:retention:trades:v1", {}, (stored) => {
  if (!isObject(stored)) return null;
  const out: Ledger = {};
  for (const [account, entries] of Object.entries(stored).slice(-20)) {
    if (!isObject(entries)) continue;
    const kept: Record<string, LedgerEntry> = {};
    for (const [id, e] of Object.entries(entries).slice(-MAX_TRADES)) {
      const x = e as Partial<LedgerEntry>;
      if (!Number.isFinite(x.t) || (x.s !== "s" && x.s !== "n" && x.s !== "u") || typeof x.n !== "string" || !/^-?\d+$/.test(x.n)) continue;
      kept[id] = { t: Number(x.t), s: x.s, n: x.n };
    }
    out[account] = kept;
  }
  return out;
});

/** Records what the events read here say about closed trades. A known stop status is never overwritten by "unknown". */
export function recordTrades(account: string, trades: readonly ClosedTrade[], stops: ReadonlyMap<string, StopFacts>, now: number): void {
  const book = tradeLedger.get()[account] ?? {};
  let changed = false;
  const next = { ...book };
  for (const t of trades) {
    const status = stops.get(t.id)?.status ?? (t.openTime === null ? "unknown" : "none");
    const s = status === "stop" ? "s" : status === "none" ? "n" : "u";
    const old = next[t.id];
    if (old && (old.s === s || s === "u") && old.n === t.net.toString()) continue;
    next[t.id] = { t: t.closeTime, s: s === "u" && old && old.s !== "u" ? old.s : s, n: t.net.toString() };
    changed = true;
  }
  if (!changed) return;
  const kept = Object.entries(next)
    .filter(([, e]) => e.t >= now - KEEP_SECONDS)
    .sort((a, b) => a[1].t - b[1].t)
    .slice(-MAX_TRADES);
  tradeLedger.set((all) => ({ ...all, [account]: Object.fromEntries(kept) }));
}

// ─────────────────────────────── Reviews ───────────────────────────────

export type ReviewRecord = { start: number; at: number; trades: number };
type Reviews = Record<string, Record<string, ReviewRecord>>;

export const weekReviews = createLocalStore<Reviews>("dp:retention:reviews:v1", {}, (stored) => {
  if (!isObject(stored)) return null;
  const out: Reviews = {};
  for (const [account, weeks] of Object.entries(stored).slice(-20)) {
    if (!isObject(weeks)) continue;
    const kept: Record<string, ReviewRecord> = {};
    for (const [key, r] of Object.entries(weeks).slice(-120)) {
      const x = r as Partial<ReviewRecord>;
      if (/^\d{4}-W\d{2}$/.test(key) && Number.isFinite(x.start) && Number.isFinite(x.at)) kept[key] = { start: weekStart(Number(x.start)), at: Number(x.at), trades: Number(x.trades) || 0 };
    }
    out[account] = kept;
  }
  return out;
});

export function markReviewed(account: string, start: number, trades: number, now: number): void {
  const s = weekStart(start);
  weekReviews.set((all) => ({ ...all, [account]: { ...(all[account] ?? {}), [weekKey(s)]: { start: s, at: now, trades } } }));
}

// ─────────────────────────────── Sessions ───────────────────────────────

type SessionBook = Record<string, { current: SessionState | null; records: SessionRecord[] }>;

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

export const sessionBook = createLocalStore<SessionBook>("dp:retention:sessions:v1", {}, (stored) => {
  if (!isObject(stored)) return null;
  const out: SessionBook = {};
  for (const [account, value] of Object.entries(stored).slice(-20)) {
    if (!isObject(value)) continue;
    const c = value.current as Partial<SessionState> | null | undefined;
    const current = c && finite(c.start) && finite(c.last) && finite(c.active) && finite(c.checkedAt) ? { start: c.start, last: c.last, active: c.active, checkedAt: c.checkedAt } : null;
    const records = Array.isArray(value.records)
      ? (value.records as Partial<SessionRecord>[]).filter((r) => r && finite(r.start) && finite(r.end) && finite(r.active)).map((r) => ({ start: r.start!, end: r.end!, active: r.active! }))
      : [];
    out[account] = { current, records: records.slice(-400) };
  }
  return out;
});

export function saveSession(account: string, current: SessionState | null, ended: SessionRecord | null, now: number): void {
  sessionBook.set((all) => {
    const book = all[account] ?? { current: null, records: [] };
    const records = ended ? pruneSessions([...book.records, ended], now) : book.records;
    return { ...all, [account]: { current, records } };
  });
}

// ─────────────────────────────── Notifications ───────────────────────────────

export const pushBudgetStore = createLocalStore<PushBudget | null>("dp:notify-budget:v1", null, reviveBudget);

/** Takes a slot of today's notification budget for `kind` (retention-notify.ts); false: show it in the app only. */
export function takeNotificationSlot(kind: NotifyKind, nowMs = Date.now()): boolean {
  const decision = takePush(pushBudgetStore.get(), kind, localDayKey(nowMs), new Date(nowMs).getHours());
  pushBudgetStore.set(decision.budget);
  return decision.allow;
}

export const retentionMisc = createLocalStore<{ reviewNotified: string | null }>("dp:retention:misc:v1", { reviewNotified: null }, (stored) =>
  isObject(stored) ? { reviewNotified: typeof stored.reviewNotified === "string" ? stored.reviewNotified : null } : null,
);

// ─────────────────────────────── Week facts for the streak ───────────────────────────────

/**
 * Per week (Monday, unix seconds): trades with and without a stop, whether it was reviewed, whether a practice
 * challenge ran. `attempts` are the challenge attempts of this account on this deployment.
 */
export function weekFacts(
  ledger: Record<string, LedgerEntry> | undefined,
  reviews: Record<string, ReviewRecord> | undefined,
  attempts: readonly { startedAt: number; endedAt: number | null }[],
  now: number,
): Map<number, WeekFacts> {
  const out = new Map<number, WeekFacts>();
  const at = (s: number): WeekFacts => {
    let f = out.get(s);
    if (!f) {
      f = { withStop: 0, noStop: 0, reviewed: false, practised: false };
      out.set(s, f);
    }
    return f;
  };
  for (const e of Object.values(ledger ?? {})) {
    if (e.s === "u") continue;
    const f = at(weekStart(e.t));
    if (e.s === "s") f.withStop += 1;
    else f.noStop += 1;
  }
  for (const r of Object.values(reviews ?? {})) at(r.start).reviewed = true;
  for (const a of attempts) {
    const last = weekStart(Math.min(now, a.endedAt ?? now));
    for (let s = weekStart(a.startedAt); s <= last; s += WEEK) if (practisedIn(attempts, s, now)) at(s).practised = true;
  }
  return out;
}

/** Closed trades of week `start` in the ledger, by stop status. */
export function ledgerWeek(ledger: Record<string, LedgerEntry> | undefined, start: number): { trades: number; withStop: number; noStop: number; net: bigint } {
  const s = weekStart(start);
  let trades = 0;
  let withStop = 0;
  let noStop = 0;
  let net = 0n;
  for (const e of Object.values(ledger ?? {})) {
    if (e.t < s || e.t >= s + WEEK) continue;
    trades += 1;
    if (e.s === "s") withStop += 1;
    else if (e.s === "n") noStop += 1;
    net += BigInt(e.n);
  }
  return { trades, withStop, noStop, net };
}
