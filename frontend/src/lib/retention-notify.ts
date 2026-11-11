/**
 * The notification budget: how many notifications may reach the phone or desktop (system notifications and pushes)
 * in a day, and which ones get the room. The in-app toast always shows; only the system notification is held.
 *
 * Priority, highest first:
 *   risk     liquidation warnings and liquidations: always delivered, and counted, so lower kinds give way;
 *   own      the trader's own price alerts, fills, stops and closes: while fewer than PUSH_DAILY_CAP were sent today;
 *   review   the weekly review reminder: while at least one slot is left for `own` after it;
 *   social   alerts about traders you follow: while two slots are left.
 * `review` and `social` also wait out quiet hours (23:00 to 07:00 local); `risk` and `own` do not.
 *
 * The cap is a product rule, not a setting: raising it needs a reason (the research behind it: docs/retention.md).
 * keeper/src/push.mjs applies the same rule to the pushes it sends while the app is closed.
 *
 * Pure: no app modules, so `node --test` can import it directly.
 */

export type NotifyKind = "risk" | "own" | "review" | "social";
export const NOTIFY_KINDS: readonly NotifyKind[] = ["risk", "own", "review", "social"];

export const PUSH_DAILY_CAP = 6;
/** Slots a kind leaves for the kinds above it. */
export const HEADROOM: Record<Exclude<NotifyKind, "risk">, number> = { own: 0, review: 1, social: 2 };
export const QUIET_FROM = 23;
export const QUIET_TO = 7;

export type PushBudget = { day: string; sent: number; byKind: Record<NotifyKind, number>; held: number };

export const emptyBudget = (day: string): PushBudget => ({ day, sent: 0, byKind: { risk: 0, own: 0, review: 0, social: 0 }, held: 0 });

/**
 * The kind of a notification from its tag, for callers that do not say: `liq-…` risk, `follow-…` social,
 * `review-…` review, anything else (fills, closes, price alerts) the trader's own.
 */
export function kindOfTag(tag: string | undefined): NotifyKind {
  if (!tag) return "own";
  if (/^liq-/.test(tag)) return "risk";
  if (/^follow-/.test(tag)) return "social";
  if (/^review-/.test(tag)) return "review";
  return "own";
}

export const isQuietHour = (hour: number): boolean => hour >= QUIET_FROM || hour < QUIET_TO;

export type PushDecision = { allow: boolean; reason: "cap" | "quiet" | null; budget: PushBudget };

/**
 * Whether one more notification of `kind` may go out on `day` (any stable key for the local day), at local `hour`.
 * Returns the budget after the decision (a fresh one when the day changed).
 */
export function takePush(budget: PushBudget | null, kind: NotifyKind, day: string, hour: number, cap = PUSH_DAILY_CAP): PushDecision {
  const b = budget && budget.day === day ? { ...budget, byKind: { ...budget.byKind } } : emptyBudget(day);
  let reason: PushDecision["reason"] = null;
  if (kind !== "risk") {
    if ((kind === "review" || kind === "social") && isQuietHour(hour)) reason = "quiet";
    else if (b.sent >= cap - HEADROOM[kind]) reason = "cap";
  }
  if (reason) {
    b.held += 1;
    return { allow: false, reason, budget: b };
  }
  b.sent += 1;
  b.byKind[kind] += 1;
  return { allow: true, reason: null, budget: b };
}

/** Restores a stored budget, or null. */
export function reviveBudget(stored: unknown): PushBudget | null {
  if (!stored || typeof stored !== "object") return null;
  const s = stored as Partial<PushBudget>;
  if (typeof s.day !== "string") return null;
  const n = (v: unknown) => (Number.isInteger(v) && (v as number) >= 0 ? (v as number) : 0);
  return { day: s.day, sent: n(s.sent), held: n(s.held), byKind: { risk: n(s.byKind?.risk), own: n(s.byKind?.own), review: n(s.byKind?.review), social: n(s.byKind?.social) } };
}

/** A stable key for the local calendar day of `ms`. */
export function localDayKey(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/**
 * Minute of the week, in UTC with Monday 00:00 as 0, of a local weekday and time: when the push relay should send
 * the weekly review reminder (Monday 09:00 local by default). `offsetMinutes` is Date#getTimezoneOffset().
 */
export function reviewMinuteUtc(offsetMinutes: number, localMinuteOfWeek = 9 * 60): number {
  const week = 7 * 24 * 60;
  return (((localMinuteOfWeek + offsetMinutes) % week) + week) % week;
}

/**
 * Minutes after Monday 00:00 UTC that the reminder is due. Weeks end on Monday 00:00 UTC, so east of UTC, where
 * Monday 09:00 comes before that, the reminder waits for the week to end (Auckland gets it at 13:00).
 * keeper/src/push.mjs applies the same rule.
 */
export function reviewDelayMinutes(atMinuteUtc: number): number {
  const week = 7 * 24 * 60;
  return Math.max(0, atMinuteUtc >= week / 2 ? atMinuteUtc - week : atMinuteUtc);
}

/** The latest time (unix seconds) at or before `now` that the weekly reminder was due. */
export function reviewDueAt(now: number, atMinuteUtc: number): number {
  const day = Math.floor(now / 86_400);
  const monday = (day - ((day + 3) % 7)) * 86_400;
  const due = monday + reviewDelayMinutes(atMinuteUtc) * 60;
  return due > now ? due - 7 * 86_400 : due;
}
