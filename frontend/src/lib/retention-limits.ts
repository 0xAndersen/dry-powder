/**
 * The Risk Desk's rules: the trader's own limits, run the way a prop desk runs them.
 *
 *   - Lowering a limit (or adding one) applies at once. Raising one (or removing it) waits RAISE_DELAY: the
 *     request is kept as `pending` and applies when its time comes. Asking again restarts the wait.
 *   - A pause stops new positions in this app. Lifting it takes LIFT_DELAY from the moment you ask.
 *   - A break (offered by the session check) stops new positions for BREAK_SECONDS.
 *   - Closing and managing positions always works; only new positions and additions wait.
 *
 * Amounts are whole collateral units (USDC) as plain numbers; event figures are 6-decimal micro-units (bigint).
 * Desk times are wall-clock unix seconds; event times are chain seconds.
 *
 * Pure: no app modules (only types), so `node --test` can import it directly.
 */
import type { EngineEvent } from "./events";

export const DAY = 86_400;
/** Raising a limit takes effect this long after the request. */
export const RAISE_DELAY = 24 * 3_600;
/** Lifting a pause takes effect this long after the request. */
export const LIFT_DELAY = 48 * 3_600;
/** The break the session check offers. */
export const BREAK_SECONDS = 10 * 60;

/**
 * The desk's limits. (The personal leverage cap stays a Settings preference that applies at once both ways: it
 * shapes the ticket's choices rather than refusing a trade.)
 */
export type LimitKey = "dailyLoss" | "dailyMargin" | "coolOff";
export const LIMIT_KEYS: readonly LimitKey[] = ["dailyLoss", "dailyMargin", "coolOff"];
/** The limits whose value in force lives in the app's existing settings (`prefs`); the margin budget lives here. */
export const PREF_KEYS: readonly LimitKey[] = ["dailyLoss", "coolOff"];

/** Null is "no limit" for every key: the loosest setting. */
export type DeskLimits = Record<LimitKey, number | null>;

export type Pending = { value: number | null; requestedAt: number; effectiveAt: number };

export type Pause = {
  since: number;
  /** When it ends by itself; null: until lifted. */
  until: number | null;
  /** When a requested lift takes effect; null: no lift requested. */
  liftAt: number | null;
};

export type Desk = {
  v: 1;
  /** "defaults": a new trader got the default limits; "migrated": taken from the earlier Settings limits; "off": none. */
  origin: "defaults" | "migrated" | "off";
  createdAt: number;
  /** The values in force (the guard compares the app's settings with these). */
  applied: DeskLimits;
  pending: Partial<Record<LimitKey, Pending>>;
  /** Minutes of active trading between session checks; 0: no session check. */
  sessionMinutes: number;
  breakUntil: number | null;
  pause: Pause | null;
  /** Monday review reminder (in the app, and through the push relay when push is on). */
  reviewReminder: boolean;
};

/** A new trader's desk: limits on, sized for practice-sized trades (50 at 10x is the Simple default). */
export const DEFAULT_LIMITS: DeskLimits = { dailyLoss: 100, dailyMargin: 1_000, coolOff: 60 };
export const DEFAULT_SESSION_MINUTES = 60;
/** 0 turns the session check off. */
export const SESSION_CHOICES = [0, 30, 60, 90, 120] as const;
export const COOL_OFF_CHOICES = [15, 60, 240] as const;

/** For a cap, a lower number is tighter; for the cool-off, a longer pause is. */
const LOWER_IS_TIGHTER: Record<LimitKey, boolean> = { dailyLoss: true, dailyMargin: true, coolOff: false };

/** True when moving `key` from `from` to `to` loosens it (which then waits RAISE_DELAY). */
export function isLooser(key: LimitKey, from: number | null, to: number | null): boolean {
  if (from === to) return false;
  if (to === null) return true;
  if (from === null) return false;
  return LOWER_IS_TIGHTER[key] ? to > from : to < from;
}

/** A positive finite number (minutes for the cool-off, collateral units otherwise), or null. */
export function cleanLimit(key: LimitKey, value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  if (key === "coolOff") return Math.min(7 * 24 * 60, n);
  return Math.min(1e12, Math.round(n * 100) / 100);
}

export function newDesk(origin: Desk["origin"], now: number, legacy?: Partial<DeskLimits>): Desk {
  const applied: DeskLimits =
    origin === "defaults"
      ? { ...DEFAULT_LIMITS }
      : origin === "migrated"
        ? { dailyLoss: legacy?.dailyLoss ?? null, dailyMargin: legacy?.dailyMargin ?? null, coolOff: legacy?.coolOff ?? null }
        : { dailyLoss: null, dailyMargin: null, coolOff: null };
  // The session check comes with the limits: on for a new trader and for one who had set limits, off otherwise.
  const sessionMinutes = origin === "off" ? 0 : DEFAULT_SESSION_MINUTES;
  return { v: 1, origin, createdAt: now, applied, pending: {}, sessionMinutes, breakUntil: null, pause: null, reviewReminder: false };
}

/** Restores a stored desk, or null when it is missing or not one. */
export function reviveDesk(stored: unknown): Desk | null {
  if (!stored || typeof stored !== "object") return null;
  const s = stored as Partial<Desk>;
  if (s.v !== 1) return null;
  const applied = {} as DeskLimits;
  for (const key of LIMIT_KEYS) applied[key] = cleanLimit(key, s.applied?.[key]);
  const pending: Desk["pending"] = {};
  for (const key of LIMIT_KEYS) {
    const p = s.pending?.[key];
    if (p && Number.isFinite(p.effectiveAt) && Number.isFinite(p.requestedAt)) pending[key] = { value: cleanLimit(key, p.value), requestedAt: Number(p.requestedAt), effectiveAt: Number(p.effectiveAt) };
  }
  const minutes = Number(s.sessionMinutes);
  const p = s.pause;
  const pause: Pause | null =
    p && Number.isFinite(p.since)
      ? { since: Number(p.since), until: Number.isFinite(p.until) ? Number(p.until) : null, liftAt: Number.isFinite(p.liftAt) ? Number(p.liftAt) : null }
      : null;
  return {
    v: 1,
    origin: s.origin === "defaults" || s.origin === "migrated" ? s.origin : "off",
    createdAt: Number(s.createdAt) || 0,
    applied,
    pending,
    // Any length is honoured (a test can shorten it); the desk offers SESSION_CHOICES.
    sessionMinutes: Number.isFinite(minutes) && minutes >= 0 && minutes <= 24 * 60 ? minutes : DEFAULT_SESSION_MINUTES,
    breakUntil: Number.isFinite(s.breakUntil) ? Number(s.breakUntil) : null,
    pause,
    reviewReminder: s.reviewReminder === true,
  };
}

export type LimitRequest = { desk: Desk; effect: "now" | "later"; effectiveAt: number };

/**
 * Asks for `value` (null: no limit). Tighter than what is in force applies now and drops any pending raise; looser
 * waits RAISE_DELAY from now, replacing an earlier request; the value in force again cancels the pending one.
 */
export function requestLimit(desk: Desk, key: LimitKey, raw: number | null, now: number): LimitRequest {
  const value = cleanLimit(key, raw);
  const pending = { ...desk.pending };
  delete pending[key];
  if (!isLooser(key, desk.applied[key], value)) {
    return { desk: { ...desk, applied: { ...desk.applied, [key]: value }, pending }, effect: "now", effectiveAt: now };
  }
  const effectiveAt = now + RAISE_DELAY;
  pending[key] = { value, requestedAt: now, effectiveAt };
  return { desk: { ...desk, pending }, effect: "later", effectiveAt };
}

export function cancelPending(desk: Desk, key: LimitKey): Desk {
  if (!desk.pending[key]) return desk;
  const pending = { ...desk.pending };
  delete pending[key];
  return { ...desk, pending };
}

/** The value in force at `now`: a pending raise whose time has come, otherwise the applied one. */
export function effectiveLimit(desk: Desk, key: LimitKey, now: number): number | null {
  const p = desk.pending[key];
  return p && p.effectiveAt <= now ? p.value : desk.applied[key];
}

export function effectiveLimits(desk: Desk, now: number): DeskLimits {
  return { dailyLoss: effectiveLimit(desk, "dailyLoss", now), dailyMargin: effectiveLimit(desk, "dailyMargin", now), coolOff: effectiveLimit(desk, "coolOff", now) };
}

/** Moves raises whose time has come into `applied`. */
export function settleDue(desk: Desk, now: number): { desk: Desk; changed: LimitKey[] } {
  const changed: LimitKey[] = [];
  const applied = { ...desk.applied };
  const pending = { ...desk.pending };
  for (const key of LIMIT_KEYS) {
    const p = pending[key];
    if (!p || p.effectiveAt > now) continue;
    applied[key] = p.value;
    delete pending[key];
    changed.push(key);
  }
  return changed.length === 0 ? { desk, changed } : { desk: { ...desk, applied, pending }, changed };
}

/**
 * The guard: the app's settings changed outside the desk (another screen wrote them). A tighter value is adopted;
 * a looser one is rolled back (`restore`) and scheduled like any other raise.
 */
export function reconcile(desk: Desk, current: Partial<DeskLimits>, now: number): { desk: Desk; restore: Partial<DeskLimits>; scheduled: LimitKey[] } {
  let next = desk;
  const restore: Partial<DeskLimits> = {};
  const scheduled: LimitKey[] = [];
  for (const key of PREF_KEYS) {
    if (!(key in current)) continue;
    const value = cleanLimit(key, current[key]);
    if (value === next.applied[key]) continue;
    if (isLooser(key, next.applied[key], value)) {
      restore[key] = next.applied[key];
      next = requestLimit(next, key, value, now).desk;
      scheduled.push(key);
    } else {
      next = requestLimit(next, key, value, now).desk;
    }
  }
  return { desk: next, restore, scheduled };
}

// ─────────────────────────────── Pause and break ───────────────────────────────

export const PAUSE_LENGTHS: readonly { key: string; label: string; seconds: number | null }[] = [
  { key: "1d", label: "1 day", seconds: DAY },
  { key: "7d", label: "1 week", seconds: 7 * DAY },
  { key: "30d", label: "30 days", seconds: 30 * DAY },
  { key: "open", label: "Until I lift it", seconds: null },
];

/** When the pause stops refusing new positions: its own end or a requested lift, whichever comes first. */
export function pauseEnd(pause: Pause): number | null {
  if (pause.until === null) return pause.liftAt;
  if (pause.liftAt === null) return pause.until;
  return Math.min(pause.until, pause.liftAt);
}

export function isPaused(desk: Desk, now: number): boolean {
  if (!desk.pause || now < desk.pause.since) return false;
  const end = pauseEnd(desk.pause);
  return end === null || now < end;
}

/** Starts a pause, or extends the one running (a longer pause is tighter, so it applies at once). */
export function startPause(desk: Desk, now: number, seconds: number | null): Desk {
  const until = seconds === null ? null : now + seconds;
  if (desk.pause && isPaused(desk, now)) {
    const current = desk.pause.until;
    const longer = current === null || until === null ? null : Math.max(current, until);
    return { ...desk, pause: { ...desk.pause, until: longer } };
  }
  return { ...desk, pause: { since: now, until, liftAt: null } };
}

/** Asks to lift the pause: it lifts LIFT_DELAY from now (or at its own end, if that is sooner). */
export function requestLift(desk: Desk, now: number): Desk {
  if (!desk.pause || !isPaused(desk, now)) return desk;
  if (desk.pause.liftAt !== null) return desk;
  return { ...desk, pause: { ...desk.pause, liftAt: now + LIFT_DELAY } };
}

export function cancelLift(desk: Desk): Desk {
  return desk.pause ? { ...desk, pause: { ...desk.pause, liftAt: null } } : desk;
}

export function startBreak(desk: Desk, now: number): Desk {
  return { ...desk, breakUntil: Math.max(desk.breakUntil ?? 0, now + BREAK_SECONDS) };
}

export const onBreak = (desk: Desk, now: number): boolean => desk.breakUntil !== null && now < desk.breakUntil;

// ─────────────────────────────── Today's figures ───────────────────────────────

export type DayFigures = {
  /** Closed and partly closed trades since `from`, after every fee and funding; liquidations at minus their margin. */
  realised: bigint;
  /** Margin put up since `from`: opens, additions and margin added. */
  margin: bigint;
  trades: number;
  liquidations: number;
};

/** What the account's events since `from` (chain seconds) add up to. */
export function dayFigures(events: readonly EngineEvent[], from: number): DayFigures {
  const out: DayFigures = { realised: 0n, margin: 0n, trades: 0, liquidations: 0 };
  for (const e of events) {
    if (e.time < from) continue;
    switch (e.type) {
      case "close":
        out.realised += e.pnl - e.fee;
        out.trades += 1;
        break;
      case "decrease":
        out.realised += e.pnl - e.fee;
        break;
      case "open":
        out.realised -= e.fee;
        out.margin += e.margin;
        break;
      case "increase":
        out.realised -= e.fee;
        out.margin += e.addedMargin;
        break;
      case "marginAdded":
        out.margin += e.amount;
        break;
      case "liquidation":
        out.realised -= e.margin;
        out.trades += 1;
        out.liquidations += 1;
        break;
      default:
        break;
    }
  }
  return out;
}

export function lastLiquidation(events: readonly EngineEvent[]): number | null {
  let last = 0;
  for (const e of events) if (e.type === "liquidation" && e.time > last) last = e.time;
  return last || null;
}

/** Unix seconds of the 00:00 UTC that starts the day holding `t`. */
export const utcDay = (t: number): number => Math.floor(t / DAY) * DAY;

export const units = (amount: number): bigint => BigInt(Math.round(amount * 1e6));

// ─────────────────────────────── What refuses a new position ───────────────────────────────

export type BlockKind = "pause" | "break" | "dailyLoss" | "coolOff" | "dailyMargin";

export type Block = {
  kind: BlockKind;
  /** When new positions are possible again (wall seconds for pause and break, chain seconds otherwise); null: until lifted. */
  until: number | null;
  /** dailyLoss: the loss so far (positive); dailyMargin: the margin put up so far. */
  used?: bigint;
  limit?: bigint;
  /** pause: when a requested lift takes effect. */
  liftAt?: number | null;
};

export type BlockInput = {
  /** Wall-clock seconds (desk timers). */
  now: number;
  /** Chain seconds (events). */
  chainNow: number;
  desk: Desk | null;
  /** The limits in force (effectiveLimits). */
  limits: Pick<DeskLimits, "dailyLoss" | "dailyMargin" | "coolOff">;
  /** Today's figures since 00:00 UTC, or null while the history is still loading. */
  today: DayFigures | null;
  /** Open positions' PnL at current prices (after funding, before close fees). */
  unrealised: bigint;
  lastLiquidation: number | null;
};

/** The first rule that refuses new positions right now, or null. Order: pause, break, loss limit, cool-off, budget. */
export function deskBlock(input: BlockInput): Block | null {
  const { now, chainNow, desk, limits, today, unrealised } = input;
  if (desk && isPaused(desk, now)) return { kind: "pause", until: pauseEnd(desk.pause!), liftAt: desk.pause!.liftAt };
  if (desk && onBreak(desk, now)) return { kind: "break", until: desk.breakUntil };
  const dayEnd = utcDay(chainNow) + DAY;
  if (limits.dailyLoss !== null && today) {
    const result = today.realised + unrealised;
    const limit = units(limits.dailyLoss);
    if (result <= -limit) return { kind: "dailyLoss", until: dayEnd, used: -result, limit };
  }
  if (limits.coolOff !== null && input.lastLiquidation !== null) {
    const until = input.lastLiquidation + Math.round(limits.coolOff * 60);
    if (chainNow < until) return { kind: "coolOff", until };
  }
  if (limits.dailyMargin !== null && today) {
    const limit = units(limits.dailyMargin);
    if (today.margin >= limit) return { kind: "dailyMargin", until: dayEnd, used: today.margin, limit };
  }
  return null;
}

/** How much of the daily loss limit today's result uses, 0..1 (null without a limit). */
export function lossUse(limit: number | null, today: DayFigures | null, unrealised: bigint): number | null {
  if (limit === null || !today) return null;
  const loss = -(today.realised + unrealised);
  if (loss <= 0n) return 0;
  const cap = units(limit);
  return cap > 0n ? Math.min(1, Number((loss * 10_000n) / cap) / 10_000) : 1;
}

/**
 * The trading key's on-chain daily margin budget (`AgentAccount.budgets(agent).perDay`, 0: none) compared with the
 * desk's budget in force. "apply": the chain should be brought in line (no budget there yet, the desk was lowered,
 * or a raise has come due); "chain-tighter": the chain is already tighter (set elsewhere), and the desk never
 * loosens it; "match": in line.
 */
export function chainBudgetState(deskBudget: number | null, chainPerDay: bigint | null): "match" | "apply" | "chain-tighter" | "unknown" {
  if (chainPerDay === null) return "unknown";
  const want = deskBudget === null ? 0n : units(deskBudget);
  if (want === chainPerDay) return "match";
  if (want === 0n) return "chain-tighter";
  return chainPerDay === 0n || want < chainPerDay ? "apply" : "chain-tighter";
}
