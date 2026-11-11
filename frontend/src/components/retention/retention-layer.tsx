"use client";

import { useEffect, useMemo, useState } from "react";
import { useApp } from "@/components/providers";
import { money } from "@/components/retention/copy";
import { useAccountKey, useDayFigures, useOwnAccount, useUnrealised } from "@/components/retention/hooks";
import { RISK_DESK_EVENT, openRiskDesk } from "@/components/retention/open-desk";
import { RiskDeskSheet } from "@/components/retention/risk-desk";
import { BreakBanner, SessionCheck } from "@/components/retention/session-check";
import { useAccountData } from "@/hooks/use-account-data";
import { useLocalStore } from "@/hooks/use-local-store";
import { useLogFeed } from "@/hooks/use-log-feed";
import { useMarketData, useNow } from "@/hooks/use-market-data";
import { closedTrades } from "@/lib/aggregate";
import type { EngineEvent } from "@/lib/events";
import { notify } from "@/lib/notify";
import { prefs } from "@/lib/prefs";
import { DAY, PREF_KEYS, dayFigures, isPaused, onBreak, reconcile, settleDue, startBreak, utcDay, type LimitKey } from "@/lib/retention-limits";
import { reviewDueAt, reviewMinuteUtc } from "@/lib/retention-notify";
import { markChecked, tickSession } from "@/lib/retention-session";
import { initDesk, ledgerWeek, prefLimits, recordTrades, retentionMisc, riskDesk, saveSession, sessionBook, tradeLedger, weekReviews, writePrefs } from "@/lib/retention-store";
import { WEEK, stopFacts, weekKey, weekStart } from "@/lib/retention-week";
import { toast } from "@/lib/toasts";
import { useUiMode } from "@/hooks/use-ui-mode";

const TICK_MS = 5_000;
/** The account's own trading: anything it did or that happened to its positions. */
const TRADING: ReadonlySet<EngineEvent["type"]> = new Set(["open", "close", "increase", "decrease", "liquidation", "orderCreated", "orderCancelled", "marginAdded"]);

/**
 * The retention layer, on every page but the trade widget: it keeps the Risk Desk's rules running (raises that come
 * due, the guard against limits raised elsewhere, the end of a break or a pause), runs the session check, records
 * closed trades for the process streak, sends the Monday review reminder when the trader asked for it, and hosts the
 * Risk Desk sheet (opened from anywhere with openRiskDesk()).
 */
export function RetentionLayer() {
  const { config: cfg } = useApp();
  const sym = cfg.collateralSymbol;
  const own = useOwnAccount();
  const key = useAccountKey(own);
  const account = useAccountData(own);
  const { clockSkew, params } = useMarketData();
  const [desk] = useLocalStore(riskDesk);
  // The mode in use (Simple before any choice): a first visit lands in Simple without asking.
  const mode = useUiMode();
  const [book] = useLocalStore(sessionBook);
  const nowMs = useNow(TICK_MS);
  const now = nowMs / 1000;
  const chainNow = now + clockSkew;
  const [deskOpen, setDeskOpen] = useState(false);
  const [check, setCheck] = useState(false);
  const [breakHidden, setBreakHidden] = useState(false);

  // Today's events of this browser's own account (since 00:00 UTC, at least three hours).
  const lookback = useMemo(() => {
    const t = Date.now() / 1000;
    return Math.min(DAY, Math.max(3 * 3_600, t - utcDay(t) + 600));
  }, [own]); // eslint-disable-line react-hooks/exhaustive-deps
  const feed = useLogFeed({ enabled: own !== undefined, trader: own, lookbackSeconds: lookback, pollMs: 4_000, maxEvents: 3_000, exactTimes: true, blockRange: 10_000 });
  const { today, lastLiquidation } = useDayFigures(feed, chainNow, true);
  const unrealised = useUnrealised(own);
  const session = key ? (book[key]?.current ?? null) : null;
  const sessionStart = session?.start ?? null;
  const sessionNet = useMemo(() => (sessionStart === null ? null : dayFigures(feed.events, sessionStart + clockSkew).realised), [sessionStart, feed.events, clockSkew]);
  const lastTradeAt = useMemo(() => {
    let last = 0;
    for (const e of feed.events) if (TRADING.has(e.type) && e.time > last) last = e.time;
    return last ? last - clockSkew : null;
  }, [feed.events, clockSkew]);

  // Set the desk up once the account, its positions and today's history are known.
  const live = feed.status.phase === "live";
  useEffect(() => {
    if (riskDesk.get() || !own || !account.data || !live) return;
    const active = account.data.positions.length > 0 || feed.events.some((e) => TRADING.has(e.type));
    initDesk({ simple: mode === "simple", active, now: Date.now() / 1000 });
  }, [own, account.data, live, feed.events, mode]);

  // The guard: a limit raised anywhere but the desk is rolled back and scheduled for 24 hours later.
  useEffect(() => {
    const guard = () => {
      const d = riskDesk.get();
      if (!d) return;
      const r = reconcile(d, prefLimits(prefs.get()), Date.now() / 1000);
      if (r.desk !== d) riskDesk.set(r.desk);
      if (Object.keys(r.restore).length > 0) {
        writePrefs(r.restore);
        toast("info", "Raising a limit takes 24 hours", "The Risk Desk applies it then. Lowering a limit is instant.", 9_000);
      }
    };
    guard();
    return prefs.subscribe(guard);
  }, []);

  // Raises that have come due, and breaks and pauses that have ended.
  useEffect(() => {
    const d = riskDesk.get();
    if (!d) return;
    const t = Date.now() / 1000;
    const settled = settleDue(d, t);
    let next = settled.desk;
    if (next.breakUntil !== null && t >= next.breakUntil) next = { ...next, breakUntil: null };
    if (next.pause && t >= next.pause.since && !isPaused(next, t)) next = { ...next, pause: null };
    if (next !== d) riskDesk.set(next);
    const inPrefs = settled.changed.filter((k) => PREF_KEYS.includes(k));
    if (inPrefs.length > 0) writePrefs(Object.fromEntries(inPrefs.map((k: LimitKey) => [k, next.applied[k]])));
    if (settled.changed.length > 0) toast("info", "Risk Desk: a raised limit applies now", "You asked for it 24 hours ago.", 9_000);
  }, [nowMs]);

  // Closed trades and their stops, for the process streak.
  useEffect(() => {
    if (!key || feed.events.length === 0) return;
    const trades = closedTrades(feed.events, params?.maxProfitMultiple ?? 10n);
    if (trades.length > 0) recordTrades(key, trades, stopFacts(feed.events), Date.now() / 1000);
  }, [key, feed.version, params?.maxProfitMultiple]); // eslint-disable-line react-hooks/exhaustive-deps

  // The session: count active trading, record it when it ends, and check in when it is time.
  useEffect(() => {
    if (!key || !desk) return;
    const t = Date.now() / 1000;
    const current = sessionBook.get()[key]?.current ?? null;
    const step = tickSession(current, {
      now: t,
      visible: document.visibilityState === "visible",
      hasPositions: (account.data?.positions.length ?? 0) > 0,
      lastTradeAt,
      interval: desk.sessionMinutes * 60,
    });
    if (step.state !== current || step.ended) saveSession(key, step.state, step.ended, t);
    if (step.due && !onBreak(desk, t)) setCheck(true);
  }, [nowMs, key]); // eslint-disable-line react-hooks/exhaustive-deps

  // The Monday reminder, when asked for: at 09:00 local (once the UTC week has ended), within a day and a half of
  // that, once per week, only after a week with trades and before it was reviewed.
  useEffect(() => {
    if (!key || !desk?.reviewReminder) return;
    const t = nowMs / 1000;
    const due = reviewDueAt(t, reviewMinuteUtc(new Date(nowMs).getTimezoneOffset()));
    if (t - due > 36 * 3_600) return;
    const last = weekStart(due) - WEEK;
    const k = weekKey(last);
    if (retentionMisc.get().reviewNotified === k || weekReviews.get()[key]?.[k]) return;
    const week = ledgerWeek(tradeLedger.get()[key], last);
    if (week.trades === 0) return;
    retentionMisc.set({ reviewNotified: k });
    notify("info", "Your week on the desk is ready", `${week.trades} trade${week.trades === 1 ? "" : "s"}, ${week.withStop} with a stop, ${money(week.net, sym, true)} net. Two minutes to review it.`, {
      kind: "review",
      tag: `review-${k}`,
      ttlMs: 20_000,
      action: { label: "Review last week", route: "review" },
    });
  }, [nowMs, key, desk?.reviewReminder]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const open = () => setDeskOpen(true);
    window.addEventListener(RISK_DESK_EVENT, open);
    return () => window.removeEventListener(RISK_DESK_EVENT, open);
  }, []);

  const acknowledge = () => {
    if (key) {
      const current = sessionBook.get()[key]?.current;
      if (current) saveSession(key, markChecked(current), null, Date.now() / 1000);
    }
    setCheck(false);
  };

  return (
    <>
      {deskOpen ? <RiskDeskSheet onClose={() => setDeskOpen(false)} figures={{ today, unrealised, lastLiquidation, session, sessionNet }} chainNow={chainNow} /> : null}
      {check && session ? (
        <SessionCheck
          active={session.active}
          net={sessionNet ?? 0n}
          unrealised={unrealised}
          sym={sym}
          onBreak={() => {
            riskDesk.set((d) => (d ? startBreak(d, Date.now() / 1000) : d));
            setBreakHidden(false);
            acknowledge();
          }}
          onContinue={acknowledge}
          onDesk={() => {
            acknowledge();
            openRiskDesk();
          }}
        />
      ) : null}
      {desk && onBreak(desk, now) && desk.breakUntil !== null && !breakHidden && !check ? <BreakBanner until={desk.breakUntil} now={now} onHide={() => setBreakHidden(true)} /> : null}
    </>
  );
}
