/**
 * The weekly review and the process streak: weeks (Monday 00:00 UTC to the next Monday), whether each closed trade
 * carried a stop, the week's summary (net result, trades, share with a stop, the biggest loss and what a stop did or
 * would have done, time spent, and one thing to try next week), and the streak those weeks add up to.
 *
 * Pure: no app modules (only types), so `node --test` can import it directly. Amounts are 6-decimal micro-units.
 */
import type { ClosedTrade } from "./aggregate";
import type { EngineEvent } from "./events";

export const DAY = 86_400;
export const WEEK = 7 * DAY;
/** Order type of a stop-loss in the engine (OrderType.StopLoss). */
export const STOP_LOSS = 2;

/** Monday 00:00 UTC of the week holding `t`. (1970-01-01 was a Thursday.) */
export function weekStart(t: number): number {
  const day = Math.floor(t / DAY);
  const sinceMonday = (day + 3) % 7;
  return (day - sinceMonday) * DAY;
}

/** ISO week key, e.g. "2026-W46". */
export function weekKey(start: number): string {
  const monday = new Date(weekStart(start) * 1000);
  // The ISO year is the year of the week's Thursday.
  const thursday = new Date(monday.getTime() + 3 * DAY * 1000);
  const year = thursday.getUTCFullYear();
  const jan1 = Date.UTC(year, 0, 1) / 1000;
  const firstThursday = jan1 + ((4 - new Date(jan1 * 1000).getUTCDay() + 7) % 7) * DAY;
  const week = 1 + Math.round((weekStart(thursday.getTime() / 1000) - weekStart(firstThursday)) / WEEK);
  return `${year}-W${String(week).padStart(2, "0")}`;
}

// ─────────────────────────────── Stops ───────────────────────────────

/** "stop": a stop-loss guarded the trade when it ended (or ended it); "none": none did; "unknown": the open is outside the history read. */
export type StopStatus = "stop" | "none" | "unknown";

export type StopFacts = {
  status: StopStatus;
  /** The stop-loss itself closed the trade. */
  closedByStop: boolean;
  /** A stop was taken off while the trade was open (and not replaced before it ended). */
  removed: boolean;
};

type StopOrder = { cancelledTx: string | null; executedTx: string | null };
type Round = { openSeen: boolean; stops: Map<bigint, StopOrder>; removed: boolean };

/**
 * For each exit (close or liquidation, by event id): did a stop-loss guard the trade at the end? Linked orders are
 * cancelled in the exit's own transaction, so a stop cancelled there still counts as in place. Events must be one
 * account's, in chain order (as the log feed keeps them).
 */
export function stopFacts(events: readonly EngineEvent[]): Map<string, StopFacts> {
  const out = new Map<string, StopFacts>();
  const rounds = new Map<string, Round>();
  const orderMarket = new Map<bigint, string>();
  const keyOf = (trader: string, market: string) => `${trader.toLowerCase()}:${market.toLowerCase()}`;
  const roundOf = (key: string): Round => {
    let r = rounds.get(key);
    if (!r) {
      r = { openSeen: false, stops: new Map(), removed: false };
      rounds.set(key, r);
    }
    return r;
  };
  for (const e of events) {
    switch (e.type) {
      case "open": {
        const r = roundOf(keyOf(e.trader, e.marketId));
        r.openSeen = true;
        r.removed = false;
        // Stops left from an earlier round trip were cancelled with it; a stop attached in this transaction stays.
        for (const [id, s] of r.stops) if (s.cancelledTx !== null || s.executedTx !== null) r.stops.delete(id);
        break;
      }
      case "orderCreated": {
        if (e.orderType !== STOP_LOSS) break;
        const key = keyOf(e.trader, e.marketId);
        roundOf(key).stops.set(e.orderId, { cancelledTx: null, executedTx: null });
        orderMarket.set(e.orderId, key);
        break;
      }
      case "orderCancelled":
      case "orderExecuted": {
        const key = orderMarket.get(e.orderId);
        if (!key) break;
        const s = roundOf(key).stops.get(e.orderId);
        if (!s) break;
        if (e.type === "orderCancelled") s.cancelledTx = e.tx;
        else s.executedTx = e.tx;
        break;
      }
      case "decrease": {
        // A stop that fired for part of the position is used up; a stop taken off earlier counts as removed.
        const r = rounds.get(keyOf(e.trader, e.marketId));
        if (r) markRemoved(r, e.tx);
        break;
      }
      case "close":
      case "liquidation": {
        const key = keyOf(e.trader, e.marketId);
        const r = roundOf(key);
        markRemoved(r, e.tx);
        let inPlace = false;
        let byStop = false;
        for (const [id, s] of r.stops) {
          if (s.cancelledTx === null && s.executedTx === null) inPlace = true;
          if (s.cancelledTx === e.tx || s.executedTx === e.tx) inPlace = true;
          if (e.type === "close" && (s.executedTx === e.tx || e.orderId === id)) byStop = true;
        }
        const status: StopStatus = inPlace || byStop ? "stop" : r.openSeen ? "none" : "unknown";
        out.set(e.id, { status, closedByStop: byStop, removed: r.removed && status !== "stop" });
        for (const id of r.stops.keys()) orderMarket.delete(id);
        rounds.delete(key);
        break;
      }
      default:
        break;
    }
  }
  return out;
}

/** Stops cancelled (outside `tx`) before the trade ended are gone: note it, and forget them. */
function markRemoved(r: Round, tx: string): void {
  for (const [id, s] of r.stops) {
    if (s.cancelledTx !== null && s.cancelledTx !== tx) {
      r.removed = true;
      r.stops.delete(id);
    } else if (s.executedTx !== null && s.executedTx !== tx) {
      r.stops.delete(id);
    }
  }
}

// ─────────────────────────────── The week ───────────────────────────────

export type WeekTrade = {
  trade: ClosedTrade;
  stop: StopStatus;
  closedByStop: boolean;
};

/**
 * What a stop did, or would have done, on the week's biggest loss:
 *   closed-by-stop      the stop closed it: the loss planned;
 *   stop-in-place       a stop was in place, but the trade closed before it was reached, or was liquidated first;
 *   half-margin         no stop: a stop at half the margin (Simple's default stop-loss, at −50%) would have closed it
 *                       at about `withStop` (half the margin plus the trade's fees) instead of `actual`;
 *   smaller-than-half   no stop, but the loss was already under half the margin: such a stop changes nothing;
 *   unknown             the open is outside the history read.
 */
export type StopEffect =
  | { kind: "closed-by-stop"; actual: bigint }
  | { kind: "stop-in-place"; actual: bigint; liquidated: boolean }
  | { kind: "half-margin"; actual: bigint; withStop: bigint }
  | { kind: "smaller-than-half"; actual: bigint }
  | { kind: "unknown"; actual: bigint };

export type Suggestion =
  | { kind: "quiet" }
  | { kind: "lower-leverage"; leverage: number | null; liquidations: number }
  | { kind: "stop-every-trade"; missing: number; trades: number }
  | { kind: "size-down"; ratio: number }
  | { kind: "shorter-sessions"; seconds: number }
  | { kind: "journal"; noted: number; trades: number }
  | { kind: "keep-going" };

export type WeekSummary = {
  start: number;
  end: number;
  key: string;
  trades: number;
  /** Net of every fee and funding (closed trades only). */
  net: bigint;
  fees: bigint;
  wins: number;
  losses: number;
  liquidations: number;
  withStop: number;
  noStop: number;
  unknown: number;
  /** withStop / (withStop + noStop), or null when no trade's stop is known. */
  stopShare: number | null;
  biggestLoss: WeekTrade | null;
  stopEffect: StopEffect | null;
  /** Seconds of active trading recorded in this browser. */
  timeSpent: number;
  /** Trades with a journal note or tag. */
  noted: number;
  suggestion: Suggestion;
};

/** What a stop did or would have done on one losing trade. */
export function stopEffectOf(w: WeekTrade): StopEffect {
  const actual = w.trade.net;
  if (w.stop === "unknown") return { kind: "unknown", actual };
  if (w.closedByStop) return { kind: "closed-by-stop", actual };
  if (w.stop === "stop") return { kind: "stop-in-place", actual, liquidated: w.trade.liquidated };
  const margin = w.trade.margin;
  if (margin === null || margin <= 0n) return { kind: "unknown", actual };
  const withStop = -(margin / 2n) - (w.trade.fees ?? 0n);
  if (actual >= withStop) return { kind: "smaller-than-half", actual };
  return { kind: "half-margin", actual, withStop };
}

const median = (values: bigint[]): bigint => {
  const s = [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return s[Math.floor((s.length - 1) / 2)] ?? 0n;
};

/** The single most useful process change for next week, from the week's own facts. */
export function suggestFor(s: Omit<WeekSummary, "suggestion">, trades: readonly WeekTrade[]): Suggestion {
  if (s.trades === 0) return { kind: "quiet" };
  if (s.liquidations > 0) {
    const liquidated = trades.filter((t) => t.trade.liquidated);
    const levs = liquidated.map((t) => t.trade.leverage).filter((x): x is number => x !== null);
    return { kind: "lower-leverage", leverage: levs.length > 0 ? Math.max(...levs) : null, liquidations: s.liquidations };
  }
  if (s.noStop > 0) return { kind: "stop-every-trade", missing: s.noStop, trades: s.withStop + s.noStop };
  const losses = trades.filter((t) => t.trade.net < 0n).map((t) => -t.trade.net);
  if (losses.length >= 3) {
    const typical = median(losses);
    const worst = losses.reduce((a, b) => (b > a ? b : a), 0n);
    if (typical > 0n && worst >= typical * 3n) return { kind: "size-down", ratio: Number((worst * 10n) / typical) / 10 };
  }
  if (s.timeSpent >= 10 * 3_600) return { kind: "shorter-sessions", seconds: s.timeSpent };
  if (s.noted * 2 < s.trades) return { kind: "journal", noted: s.noted, trades: s.trades };
  return { kind: "keep-going" };
}

export type WeekInput = {
  start: number;
  /** Closed trades (any period: the week's are picked by close time). */
  trades: readonly ClosedTrade[];
  stops: ReadonlyMap<string, StopFacts>;
  /** Seconds of active trading in the week (retention-session.activeBetween). */
  timeSpent: number;
  /** Ids of trades with a journal note or tag. */
  noted: ReadonlySet<string>;
};

export function summarizeWeek(input: WeekInput): WeekSummary {
  const start = weekStart(input.start);
  const end = start + WEEK;
  const week: WeekTrade[] = input.trades
    .filter((t) => t.closeTime >= start && t.closeTime < end)
    .map((trade) => {
      const facts = input.stops.get(trade.id);
      return { trade, stop: facts?.status ?? (trade.openTime === null ? "unknown" : "none"), closedByStop: facts?.closedByStop ?? false };
    });
  let net = 0n;
  let fees = 0n;
  let wins = 0;
  let losses = 0;
  let liquidations = 0;
  let withStop = 0;
  let noStop = 0;
  let unknown = 0;
  let noted = 0;
  let biggestLoss: WeekTrade | null = null;
  for (const w of week) {
    const t = w.trade;
    net += t.net;
    fees += t.fees ?? 0n;
    if (t.net > 0n) wins += 1;
    else if (t.net < 0n) losses += 1;
    if (t.liquidated) liquidations += 1;
    if (w.stop === "stop") withStop += 1;
    else if (w.stop === "none") noStop += 1;
    else unknown += 1;
    if (input.noted.has(t.id)) noted += 1;
    if (t.net < 0n && (!biggestLoss || t.net < biggestLoss.trade.net)) biggestLoss = w;
  }
  const known = withStop + noStop;
  const base = {
    start,
    end,
    key: weekKey(start),
    trades: week.length,
    net,
    fees,
    wins,
    losses,
    liquidations,
    withStop,
    noStop,
    unknown,
    stopShare: known > 0 ? withStop / known : null,
    biggestLoss,
    stopEffect: biggestLoss ? stopEffectOf(biggestLoss) : null,
    timeSpent: Math.max(0, Math.round(input.timeSpent)),
    noted,
  };
  return { ...base, suggestion: suggestFor(base, week) };
}

/**
 * The indexer's per-day figures (stats.json `traders[…].days`: day number, realised `r`, fees `f`, trades `t`,
 * liquidations `x`) summed over the week, for when the events read here do not reach back to its start.
 */
export function weekFromDays(days: readonly { i: number; r: bigint; f: bigint; t: number; x: number }[], start: number): { net: bigint; trades: number; liquidations: number } {
  const from = Math.floor(weekStart(start) / DAY);
  const to = from + 7;
  let net = 0n;
  let trades = 0;
  let liquidations = 0;
  for (const d of days) {
    if (d.i < from || d.i >= to) continue;
    net += d.r - d.f;
    trades += d.t;
    liquidations += d.x;
  }
  return { net, trades, liquidations };
}

// ─────────────────────────────── The process streak ───────────────────────────────
//
// Weekly, forgiving, and counted only for good process. Never for volume, P&L or trade count.
//
// A week counts when any of these holds:
//   plan      at least one closed trade, and every trade whose stop is known carried a stop;
//   review    the week was marked reviewed (during it, or late, until the end of the following week);
//   practice  a practice challenge ran during the week.
//
// A week that does not count never takes weeks away:
//   rest      nothing happened (no known trades, no practice): the streak waits;
//   frozen    you traded but the week did not count, and this month's freeze (one per calendar month, UTC) covered
//             it: the streak carries on as if nothing happened;
//   paused    the same without a freeze left: the streak keeps its count and resumes with the next week that counts.
// The current week, and last week while it can still be reviewed, are "open": they only ever add.

export const FREEZES_PER_MONTH = 1;

export type WeekFacts = {
  /** Closed trades with a stop at the end. */
  withStop: number;
  /** Closed trades without one. */
  noStop: number;
  reviewed: boolean;
  practised: boolean;
};

export type WeekState = "counted" | "rest" | "frozen" | "paused" | "open";
export type Reason = "plan" | "review" | "practice";

export type StreakWeek = { start: number; key: string; state: WeekState; reasons: Reason[] };

export type Streak = {
  /** Weeks that counted. */
  weeks: number;
  status: "new" | "active" | "paused";
  /** Freezes left in the current month. */
  freezesLeft: number;
  /** Every week from the first that counted to the current one, oldest first. */
  history: StreakWeek[];
};

export const EMPTY_FACTS: WeekFacts = { withStop: 0, noStop: 0, reviewed: false, practised: false };

export function reasonsFor(f: WeekFacts): Reason[] {
  const out: Reason[] = [];
  if (f.withStop > 0 && f.noStop === 0) out.push("plan");
  if (f.reviewed) out.push("review");
  if (f.practised) out.push("practice");
  return out;
}

/** Something happened: a trade whose stop is known, or practice. Trades of unknown status never count against you. */
export const isActive = (f: WeekFacts): boolean => f.withStop + f.noStop > 0 || f.practised;

/** A week belongs to the month (UTC) of its Monday. */
const monthOf = (start: number): string => {
  const d = new Date(start * 1000);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
};

/** Whether week `start` can still be marked reviewed at `now`: the current week, and last week until the current one ends. */
export function reviewable(start: number, now: number): boolean {
  const s = weekStart(start);
  const current = weekStart(now);
  return s === current || s === current - WEEK;
}

/**
 * The streak at `now` from per-week facts (keyed by the week's Monday, unix seconds). Weeks before the first one
 * that counted are ignored, so a rough start costs nothing.
 */
export function computeStreak(facts: ReadonlyMap<number, WeekFacts>, now: number, freezesPerMonth = FREEZES_PER_MONTH): Streak {
  const current = weekStart(now);
  const byWeek = new Map<number, WeekFacts>();
  for (const [s, f] of facts) byWeek.set(weekStart(s), f);
  const starts = [...byWeek.keys()].filter((s) => s <= current).sort((a, b) => a - b);
  const first = starts.find((s) => reasonsFor(byWeek.get(s) ?? EMPTY_FACTS).length > 0);
  const history: StreakWeek[] = [];
  const used = new Map<string, number>();
  let weeks = 0;
  let status: Streak["status"] = "new";
  if (first !== undefined) {
    for (let s = first; s <= current; s += WEEK) {
      const f = byWeek.get(s) ?? EMPTY_FACTS;
      const reasons = reasonsFor(f);
      let state: WeekState;
      if (reasons.length > 0) {
        state = "counted";
        weeks += 1;
        status = "active";
      } else if (reviewable(s, now)) {
        // Still open: the current week, and last week until a late review is no longer possible.
        state = "open";
      } else if (!isActive(f)) {
        state = "rest";
      } else {
        const month = monthOf(s);
        const n = used.get(month) ?? 0;
        if (n < freezesPerMonth) {
          used.set(month, n + 1);
          state = "frozen";
        } else {
          state = "paused";
          status = "paused";
        }
      }
      history.push({ start: s, key: weekKey(s), state, reasons });
    }
  }
  return { weeks, status, freezesLeft: Math.max(0, freezesPerMonth - (used.get(monthOf(current)) ?? 0)), history };
}

/** Whether a practice challenge ran during the week starting at `start` (an attempt still running counts up to `now`). */
export function practisedIn(attempts: readonly { startedAt: number; endedAt: number | null }[], start: number, now: number): boolean {
  const s = weekStart(start);
  const e = s + WEEK;
  return attempts.some((a) => a.startedAt < e && a.startedAt <= now && (a.endedAt ?? now) >= s);
}
