"use client";

import { useEffect, useMemo, useState } from "react";
import { AppLink } from "@/components/app-link";
import { useApp } from "@/components/providers";
import { fmtSpent, fmtWeek, fmtWhen, money, stopEffectText, suggestionText } from "@/components/retention/copy";
import { useAccountKey, useOwnAccount, useStreak } from "@/components/retention/hooks";
import { openRiskDesk } from "@/components/retention/open-desk";
import { ReviewReminder } from "@/components/retention/review-reminder";
import { STREAK_RULES, StreakChip, StreakWeeks } from "@/components/retention/streak";
import { useLocalStore } from "@/hooks/use-local-store";
import { useLogFeed } from "@/hooks/use-log-feed";
import { useMarketData, useNow } from "@/hooks/use-market-data";
import { useStatsFile } from "@/hooks/use-venue-stats";
import { useAccountView } from "@/hooks/use-wallet";
import { closedTrades } from "@/lib/aggregate";
import { fmtPercent } from "@/lib/format";
import { journal, journalKey } from "@/lib/journal";
import { activeBetween } from "@/lib/retention-session";
import { markReviewed, recordTrades, sessionBook, weekReviews } from "@/lib/retention-store";
import { WEEK, reviewable, stopFacts, summarizeWeek, weekFromDays, weekKey, weekStart, type WeekTrade } from "@/lib/retention-week";
import { uiMode } from "@/lib/ui-mode";

const DAY = 86_400;
const WEEKS = [
  { offset: 0, label: "This week" },
  { offset: 1, label: "Last week" },
  { offset: 2, label: "2 weeks ago" },
  { offset: 3, label: "3 weeks ago" },
] as const;

function Figure({ label, children, sub, testId }: { label: string; children: React.ReactNode; sub?: React.ReactNode; testId?: string }) {
  return (
    <div className="min-w-0 px-3 py-3">
      <dt className="text-xs text-muted">{label}</dt>
      <dd className="num mt-0.5 truncate text-xl font-semibold leading-tight" data-testid={testId}>
        {children}
      </dd>
      {sub ? <dd className="mt-0.5 truncate text-2xs text-faint">{sub}</dd> : null}
    </div>
  );
}

const tone = (v: bigint) => (v > 0n ? "text-long" : v < 0n ? "text-short" : "");

/**
 * Your week: a two-minute weekly review. Net result after fees and funding, trades, the share that carried a stop,
 * the biggest loss and what a stop did or would have done, time spent trading here, and one thing to try next week.
 * Marking the week reviewed counts for the process streak. Weeks run Monday to Sunday, UTC.
 */
export function ReviewScreen() {
  const { config: cfg } = useApp();
  const sym = cfg.collateralSymbol;
  const view = useAccountView();
  const own = useOwnAccount();
  const key = useAccountKey(own);
  const { params, byId } = useMarketData();
  const [mode] = useLocalStore(uiMode);
  const nowMs = useNow(30_000);
  const now = nowMs / 1000;
  const current = weekStart(now);
  // On Monday and Tuesday (UTC) the week worth reviewing is the one that just ended.
  const [offset, setOffset] = useState<number>(() => (Math.floor((Date.now() / 1000 - weekStart(Date.now() / 1000)) / DAY) < 2 ? 1 : 0));
  const start = current - offset * WEEK;
  const key7 = weekKey(start);

  // The account's events: read back to two days before the week, so trades opened just before it are complete.
  const since = cfg.overrides.includes("engine") ? null : cfg.deployedAt;
  const lookback = useMemo(() => Math.min(3 * DAY, Math.max(3_600, Date.now() / 1000 - (since ?? 0) + 600)), [own]); // eslint-disable-line react-hooks/exhaustive-deps
  const feed = useLogFeed({ enabled: own !== undefined, trader: own, lookbackSeconds: lookback, exactTimes: true, maxEvents: 8_000, blockRange: 10_000 });
  const wantFrom = Math.max(since ?? 0, start - 2 * DAY);
  const { phase, pending, loadedFrom, loadedFromTime } = feed.status;
  const covered = loadedFromTime > 0 && (loadedFromTime <= wantFrom + 60 || loadedFrom <= 0);
  useEffect(() => {
    if (phase !== "live" || pending > 0 || loadedFromTime === 0 || loadedFrom <= 0 || covered) return;
    void feed.extend(Math.min(loadedFromTime - wantFrom + 600, 7 * DAY));
  }, [phase, pending, loadedFromTime, loadedFrom, wantFrom, covered]); // eslint-disable-line react-hooks/exhaustive-deps

  const trades = useMemo(() => closedTrades(feed.events, params?.maxProfitMultiple ?? 10n), [feed.events, params?.maxProfitMultiple]);
  const stops = useMemo(() => stopFacts(feed.events), [feed.events]);
  useEffect(() => {
    if (key && trades.length > 0) recordTrades(key, trades, stops, Date.now() / 1000);
  }, [key, trades, stops]);

  const [entries] = useLocalStore(journal);
  const noted = useMemo(() => new Set(trades.filter((t) => entries[journalKey(cfg.chainId, cfg.perpEngine, t.id)]).map((t) => t.id)), [trades, entries, cfg.chainId, cfg.perpEngine]);
  const [book] = useLocalStore(sessionBook);
  const sessions = key ? book[key] : undefined;
  const timeSpent = activeBetween(sessions?.records ?? [], start, start + WEEK, sessions?.current);
  const summary = useMemo(() => summarizeWeek({ start, trades, stops, timeSpent, noted }), [start, trades, stops, timeSpent, noted]);
  const weekTrades = useMemo<WeekTrade[]>(
    () =>
      trades
        .filter((t) => t.closeTime >= start && t.closeTime < start + WEEK)
        .map((trade) => ({ trade, stop: stops.get(trade.id)?.status ?? "unknown", closedByStop: stops.get(trade.id)?.closedByStop ?? false })),
    [trades, stops, start],
  );

  // The indexer's figures for the week, when its snapshot is published and the events here do not reach back yet.
  const stats = useStatsFile();
  const indexed = useMemo(() => {
    if (!own || stats.data?.status !== "ready") return null;
    const t = stats.data.state.traders[own.toLowerCase()];
    return t ? weekFromDays(t.days, start) : null;
  }, [stats.data, own, start]);

  const streak = useStreak(own, now);
  const [reviews] = useLocalStore(weekReviews);
  const reviewed = key ? reviews[key]?.[key7] : undefined;
  const canReview = reviewable(start, now) && summary.trades > 0 && covered;
  const [justReviewed, setJustReviewed] = useState(false);

  const heading = (
    <div className="flex flex-wrap items-end justify-between gap-3 px-1 pt-2">
      <div>
        <h1 className="wide text-xl font-semibold leading-tight sm:text-2xl">Your week</h1>
        <p className="mt-1 max-w-[62ch] text-[0.8125rem] text-muted">Two minutes on how the week went: what you made or lost after fees, how many trades had a stop, and one thing to try next week.</p>
      </div>
      {mode === "simple" ? (
        <AppLink route="simple" className="btn btn-sm">
          Back to Up or down
        </AppLink>
      ) : null}
    </div>
  );

  if (!own) {
    return (
      <div className="mx-auto flex w-full max-w-[60rem] flex-col gap-2" data-testid="review">
        {heading}
        <section className="panel px-4 py-12 text-center text-muted">
          {view.watching ? "The weekly review is for your own account: stop watching to see yours." : "Connect your wallet to review your week."}
        </section>
      </div>
    );
  }

  const loading = phase === "starting" || (phase === "backfilling" && feed.events.length === 0);
  const effect = summary.stopEffect;
  const try_ = suggestionText(summary.suggestion);
  const biggest = summary.biggestLoss;
  const biggestInst = biggest ? byId.get(biggest.trade.marketId.toLowerCase()) : undefined;

  return (
    <div className="mx-auto flex w-full max-w-[60rem] flex-col gap-2" data-testid="review">
      {heading}

      <div className="flex flex-wrap items-center justify-between gap-2 px-1">
        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Week">
          {WEEKS.map((w) => (
            <button key={w.offset} type="button" className="chip" aria-pressed={offset === w.offset} onClick={() => setOffset(w.offset)} data-testid={`review-week-${w.offset}`}>
              {w.label}
            </button>
          ))}
        </div>
        <p className="text-xs text-faint" role="status" aria-live="polite" data-testid="review-coverage">
          {fmtWeek(start)}, UTC{offset === 0 ? ", so far" : ""}. {loading ? "Reading your history…" : covered ? "Every trade of the week is read from the chain." : "Reading further back…"}
        </p>
      </div>

      {!covered && indexed ? (
        <p className="notice" data-testid="review-indexed">
          From the venue&rsquo;s indexer while the history loads: {indexed.trades} trade{indexed.trades === 1 ? "" : "s"}, {money(indexed.net, sym, true)} net{indexed.liquidations > 0 ? `, ${indexed.liquidations} liquidated` : ""}.
        </p>
      ) : null}

      <section className="panel" aria-label="The week in numbers">
        <dl className="grid grid-cols-2 sm:grid-cols-4">
          <Figure label="Net result" sub={`after ${money(summary.fees, sym)} in fees and funding`} testId="review-net">
            <span className={tone(summary.net)}>{money(summary.net, sym, true)}</span>
          </Figure>
          <Figure label="Trades" sub={summary.trades > 0 ? `${summary.wins} won, ${summary.losses} lost${summary.liquidations > 0 ? `, ${summary.liquidations} liquidated` : ""}` : undefined} testId="review-trades">
            {summary.trades}
          </Figure>
          <Figure label="With a stop" sub={summary.unknown > 0 ? `${summary.unknown} opened before the history read here` : summary.trades > 0 ? `${summary.withStop} of ${summary.withStop + summary.noStop}` : undefined} testId="review-stops">
            {summary.stopShare === null ? "—" : fmtPercent(summary.stopShare, 0)}
          </Figure>
          <Figure label="Time trading" sub="active, in this browser" testId="review-time">
            {fmtSpent(summary.timeSpent)}
          </Figure>
        </dl>
      </section>

      <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
        <section className="panel px-3 py-3" aria-label="Biggest loss" data-testid="review-biggest">
          <h2 className="panel-title">Biggest loss</h2>
          {biggest ? (
            <>
              <p className="mt-1.5 text-[0.8125rem]">
                <span className="font-semibold">{biggestInst?.symbol ?? "A trade"}</span> {biggest.trade.isLong === null ? "" : biggest.trade.isLong ? "long" : "short"}
                {biggest.trade.leverage !== null ? ` at ${biggest.trade.leverage}x` : ""}, closed {fmtWhen(biggest.trade.closeTime, now)}: <span className="num text-short">{money(biggest.trade.net, sym, true)}</span>
                {biggest.trade.liquidated ? " (liquidated)" : ""}.
              </p>
              {effect ? (
                <p className="mt-1 text-[0.8125rem] text-muted" data-testid="review-stop-effect">
                  {stopEffectText(effect, sym)}
                </p>
              ) : null}
            </>
          ) : (
            <p className="mt-1.5 text-[0.8125rem] text-muted">{summary.trades > 0 ? "No losing trade this week." : "No closed trades this week."}</p>
          )}
        </section>
        <section className="panel px-3 py-3" aria-label="One thing to try next week" data-testid="review-try">
          <h2 className="panel-title">One thing to try next week</h2>
          <p className="mt-1.5 text-[0.8125rem] font-semibold">{try_.title}</p>
          <p className="mt-0.5 text-[0.8125rem] text-muted">{try_.body}</p>
        </section>
      </div>

      {weekTrades.length > 0 ? (
        <section className="panel min-w-0" aria-label="The week's trades">
          <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-line px-3 py-2">
            <h2 className="panel-title">Trades</h2>
            <span className="text-2xs text-faint">
              {summary.noted} of {summary.trades} with a journal note.{" "}
              <AppLink route="portfolio" className="link">
                Journal
              </AppLink>
            </span>
          </div>
          <ul className="divide-y divide-line" data-testid="review-trade-list">
            {weekTrades.slice(-12).reverse().map((w) => (
              <li key={w.trade.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-[0.8125rem]">
                <span className="min-w-0">
                  <span className="font-semibold">{byId.get(w.trade.marketId.toLowerCase())?.symbol ?? "Unknown"}</span>{" "}
                  {w.trade.isLong !== null ? <span className={w.trade.isLong ? "text-long" : "text-short"}>{w.trade.isLong ? "Long" : "Short"}</span> : null}
                  <span className="ml-2 text-xs text-faint">{fmtWhen(w.trade.closeTime, now)}</span>
                </span>
                <span className="flex items-center gap-3">
                  <span className={`tag ${w.stop === "stop" ? "" : "text-faint"}`}>{w.stop === "stop" ? (w.closedByStop ? "Closed by its stop" : "Stop") : w.stop === "none" ? "No stop" : "Stop not known"}</span>
                  <span className={`num ${tone(w.trade.net)}`}>{money(w.trade.net, sym, true)}</span>
                </span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <section className="panel px-3 py-3" aria-label="Review and streak" data-testid="review-streak">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 flex-wrap items-center gap-3">
            <StreakChip streak={streak} />
            {streak ? <StreakWeeks history={streak.history} /> : null}
          </div>
          {reviewed && !justReviewed ? (
            <p className="text-[0.8125rem] text-muted" data-testid="review-done">
              Reviewed {fmtWhen(reviewed.at, now)}.{" "}
              {canReview && reviewed.trades !== summary.trades ? (
                <button type="button" className="link" onClick={() => key && (markReviewed(key, start, summary.trades, Date.now() / 1000), setJustReviewed(true))}>
                  Review again ({summary.trades - reviewed.trades} new)
                </button>
              ) : null}
            </p>
          ) : justReviewed ? (
            <p className="text-[0.8125rem] text-long" role="status" data-testid="review-done">
              Reviewed. This week counts for your process streak.
            </p>
          ) : (
            <button
              type="button"
              className="btn btn-primary"
              disabled={!canReview}
              onClick={() => {
                if (!key) return;
                markReviewed(key, start, summary.trades, Date.now() / 1000);
                setJustReviewed(true);
              }}
              data-testid="review-mark"
            >
              Mark this week reviewed
            </button>
          )}
        </div>
        {!reviewed && !justReviewed && !canReview ? (
          <p className="mt-2 text-xs text-faint">
            {!reviewable(start, now) ? "Weeks before last week can no longer be marked reviewed." : summary.trades === 0 ? "Nothing to review yet: no closed trades this week." : "Waiting for the whole week's history."}
          </p>
        ) : null}
        <ul className="mt-2 grid gap-0.5 text-xs text-faint">
          {STREAK_RULES.map((r) => (
            <li key={r}>{r}</li>
          ))}
          {streak && streak.status !== "new" ? <li>{streak.freezesLeft > 0 ? "This month's freeze is still there." : "This month's freeze is used; a new one comes on the 1st."}</li> : null}
        </ul>
      </section>

      <section className="panel px-3 py-3" aria-label="Habits">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="panel-title">Keep the habit easy</h2>
          <button type="button" className="btn btn-sm" onClick={openRiskDesk} data-testid="review-risk-desk">
            Risk Desk
          </button>
        </div>
        <ReviewReminder />
      </section>
    </div>
  );
}
