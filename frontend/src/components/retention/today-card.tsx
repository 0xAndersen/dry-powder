"use client";

import { useMemo } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { AppLink } from "@/components/app-link";
import { useApp } from "@/components/providers";
import { blockText, money } from "@/components/retention/copy";
import { useOwnAccount, useUnrealised } from "@/components/retention/hooks";
import { openRiskDesk } from "@/components/retention/open-desk";
import { useAccountData } from "@/hooks/use-account-data";
import { useLocalStore } from "@/hooks/use-local-store";
import type { LogFeedHandle } from "@/hooks/use-log-feed";
import { useMarketData, useNow } from "@/hooks/use-market-data";
import { fmtNum, fmtUsdc, priceToNum } from "@/lib/format";
import type { Instrument } from "@/lib/instruments";
import { valuePosition } from "@/lib/position";
import { prefs } from "@/lib/prefs";
import { MACRO_LABEL, MACRO_UNTIL, upcomingMacro } from "@/lib/retention-calendar";
import { dayFigures, deskBlock, lastLiquidation, units, utcDay } from "@/lib/retention-limits";
import { limitsInForce, riskDesk } from "@/lib/retention-store";
import { alertCues, fundingAprBps, fundingCues, fundingPer8h, positionCues } from "@/lib/retention-today";
import { movePct, simpleName } from "@/lib/simple";
import type { StatsFileResult } from "@/lib/stats-file";
import { priceAlerts } from "@/lib/storage";

const DATE = new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short" });
const CLOCK = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false });

function when(at: number, nowSeconds: number): string {
  const d = new Date(at * 1000);
  const today = new Date(nowSeconds * 1000);
  const tomorrow = new Date((nowSeconds + 86_400) * 1000);
  const clock = CLOCK.format(d);
  if (at < nowSeconds) return `earlier today at ${clock}`;
  if (d.toDateString() === today.toDateString()) return `today at ${clock}`;
  if (d.toDateString() === tomorrow.toDateString()) return `tomorrow at ${clock}`;
  return `${DATE.format(d)} at ${clock}`;
}

const list = (names: string[]): string => (names.length <= 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`);

type Cue = { id: string; tone: "calm" | "watch" | "close"; text: string };

/**
 * Today, on the Simple home: the trader's own plan cues. How far each open trade is from its stop and from closing on
 * its own, alerts about to trigger, scheduled releases that can move the markets they trade, funding that is unusual
 * where they hold a position, and where today stands against the loss limit. No movers, no popularity.
 */
export function TodayCard({ feed }: { feed: LogFeedHandle }) {
  const { config: cfg } = useApp();
  const sym = cfg.collateralSymbol;
  const own = useOwnAccount();
  const account = useAccountData(own);
  const { prices, params, byId, clockSkew } = useMarketData();
  const [alerts] = useLocalStore(priceAlerts);
  const [desk] = useLocalStore(riskDesk);
  const [p] = useLocalStore(prefs);
  const unrealised = useUnrealised(own);
  const nowMs = useNow(15_000);
  const now = nowMs / 1000;
  const chainNow = now + clockSkew;
  const queryClient = useQueryClient();

  // The indexer's funding history, when another page already loaded it (never fetched just for this card).
  const history = useMemo(() => {
    for (const [, data] of queryClient.getQueriesData<StatsFileResult>({ queryKey: ["stats-file"] })) if (data?.status === "ready") return data.history;
    return null;
  }, [queryClient, nowMs]); // eslint-disable-line react-hooks/exhaustive-deps

  const cues = useMemo<Cue[]>(() => {
    if (!account.data || !params) return [];
    const out: Cue[] = [];
    const nameOf = (id: string) => {
      const inst = byId.get(id.toLowerCase());
      return inst ? simpleName(inst) : "This market";
    };
    const positions = account.data.positions;
    const orders = new Map(account.data.orders.map((o) => [o.id, o.order]));

    // Open trades: distance to the stop and to closing on their own (liquidation).
    const inputs = positions.map((pos) => {
      const id = pos.position.priceId.toLowerCase();
      const mark = prices.get(id)?.mark ?? null;
      const value = valuePosition(pos, mark, params.maxProfitMultiple);
      const stop = pos.position.slOrderId !== 0n ? orders.get(pos.position.slOrderId) : undefined;
      return {
        key: pos.key,
        marketId: id,
        isLong: pos.position.isLong,
        mark: mark !== null ? priceToNum(mark) : null,
        liquidationPrice: value.liquidationPrice !== null ? priceToNum(value.liquidationPrice) : null,
        stopPrice: stop ? priceToNum(stop.triggerPrice) : null,
      };
    });
    for (const c of positionCues(inputs)) {
      const side = c.isLong ? "up" : "down";
      const liq = c.toLiquidation === null ? "it cannot close on its own" : `${movePct(c.toLiquidation)} from closing on its own`;
      const text =
        c.toStop === null
          ? `${nameOf(c.marketId)} ${side} has no stop: ${liq}.`
          : c.toStop <= 0
            ? `${nameOf(c.marketId)} ${side} is at its stop; ${liq}.`
            : `${nameOf(c.marketId)} ${side}: ${movePct(c.toStop)} from your stop, ${liq}.`;
      out.push({ id: `pos-${c.key}`, tone: c.toStop === null && c.tone === "calm" ? "watch" : c.tone, text });
    }

    // The trader's own alerts close to triggering.
    for (const a of alertCues(alerts, (id) => prices.get(id.toLowerCase())?.display ?? null)) {
      const inst = byId.get(a.marketId.toLowerCase());
      out.push({ id: `alert-${a.id}`, tone: "calm", text: `Your alert on ${nameOf(a.marketId)} at ${fmtNum(a.price, inst?.priceDecimals ?? 2)} is ${movePct(a.away)} away.` });
    }

    // The markets this trader is in: open trades, today's closed trades and their alerts.
    const traded = new Set<string>(inputs.map((i) => i.marketId));
    for (const e of feed.events) if ((e.type === "open" || e.type === "close") && e.time >= chainNow - 7 * 86_400) traded.add(e.marketId.toLowerCase());
    for (const a of alerts) if (a.firedAt === null) traded.add(a.marketId.toLowerCase());
    const tradedInstruments = [...traded].map((id) => byId.get(id)).filter((i): i is Instrument => i !== undefined);

    // Scheduled US releases: they move anything priced against the dollar, which is every market but the crosses.
    const affected = tradedInstruments.filter((i) => i.kind !== "cross");
    if (affected.length > 0) {
      for (const ev of upcomingMacro(now)) {
        const names = [...new Set(affected.map(simpleName))].slice(0, 3);
        out.push({ id: `macro-${ev.kind}-${ev.at}`, tone: "calm", text: `${MACRO_LABEL[ev.kind]} ${when(ev.at, now)}: it can move ${list(names)}. Check your stops first.` });
      }
      if (now > MACRO_UNTIL) out.push({ id: "macro-stale", tone: "calm", text: "The release calendar ends here: update it to see scheduled releases." });
    }

    // Funding that is unusual for a market they hold.
    const held = new Map(positions.map((pos) => [pos.position.priceId.toLowerCase(), pos]));
    const funding = fundingCues(
      tradedInstruments
        .filter((i) => i.expiry === 0 && !i.upside)
        .map((i) => ({
          marketId: i.id.toLowerCase(),
          aprBps: fundingAprBps(i.fundingRate),
          history: history?.hourly[i.id.toLowerCase()]?.map((h) => h.fundingBps) ?? null,
          isLong: held.get(i.id.toLowerCase())?.position.isLong ?? null,
        })),
    );
    for (const f of funding) {
      const payers = f.aprBps > 0 ? "up trades pay" : "down trades pay";
      const pos = held.get(f.marketId);
      if (pos) {
        const size = Number(pos.position.size) / 1e6;
        const per8h = fundingPer8h(size, f.aprBps, pos.position.isLong);
        const amount = `${fmtUsdc(units(Math.abs(per8h)))} ${sym}`;
        out.push({ id: `funding-${f.marketId}`, tone: f.pays ? "watch" : "calm", text: `Funding on ${nameOf(f.marketId)} is unusually high (${payers}): your trade ${f.pays ? "pays" : "earns"} about ${amount} every 8 hours.` });
      } else {
        out.push({ id: `funding-${f.marketId}`, tone: "calm", text: `Funding on ${nameOf(f.marketId)} is unusually high: ${payers} about ${(Math.abs(f.aprBps) / 100).toFixed(0)}% a year.` });
      }
    }
    return out;
  }, [account.data, params, prices, byId, alerts, feed.events, chainNow, now, history, sym]);

  if (!own) return null;

  const limits = limitsInForce(desk, p, now);
  const today = dayFigures(feed.events, utcDay(chainNow));
  const block = deskBlock({ now, chainNow, desk, limits, today, unrealised, lastLiquidation: lastLiquidation(feed.events) });
  const result = today.realised + unrealised;
  const lossLine =
    limits.dailyLoss === null
      ? "No daily loss limit set."
      : result < 0n
        ? `Daily loss limit: ${fmtUsdc(-result)} of ${fmtUsdc(units(limits.dailyLoss))} ${sym} used today.`
        : `Daily loss limit: ${fmtUsdc(units(limits.dailyLoss))} ${sym}, none of it used today.`;

  return (
    <section className="pb-6" aria-labelledby="simple-today" data-testid="today-card">
      <div className="rounded-[14px] border border-line bg-panel p-4">
        <div className="flex items-baseline justify-between gap-3">
          <h2 id="simple-today" className="s-name text-[1.25rem]">
            Today
          </h2>
          <span className="text-xs text-muted">{DATE.format(new Date(nowMs))}</span>
        </div>
        {block ? (
          <p className="mt-2 rounded-[10px] border border-warn/50 bg-warn/10 px-3 py-2 text-[0.8125rem] text-text" role="status" data-testid="today-block">
            {blockText(block, sym, now)}.
          </p>
        ) : null}
        <ul className="mt-2 grid gap-1.5 text-[0.8125rem]" data-testid="today-cues">
          {cues.length === 0 ? <li className="text-muted">Nothing on your plan today.</li> : null}
          {cues.map((c) => (
            <li key={c.id} className="flex items-start gap-2">
              <span className="mt-[0.45rem] inline-block h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: c.tone === "close" ? "var(--color-short)" : c.tone === "watch" ? "var(--color-warn)" : "var(--color-line-strong)" }} aria-hidden="true" />
              <span>{c.text}</span>
            </li>
          ))}
          <li className="flex items-start gap-2 text-muted" data-testid="today-loss">
            <span className="mt-[0.45rem] inline-block h-1.5 w-1.5 shrink-0 rounded-full bg-line-strong" aria-hidden="true" />
            <span>
              {lossLine}
              {unrealised !== 0n && limits.dailyLoss !== null ? ` Open trades count: ${money(unrealised, sym, true)} now.` : ""}
            </span>
          </li>
        </ul>
        <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-xs">
          <button type="button" className="text-muted underline underline-offset-2 hover:text-text" onClick={openRiskDesk} data-testid="today-risk-desk">
            Risk Desk
          </button>
          <AppLink route="review" className="text-muted underline underline-offset-2 hover:text-text">
            Your week
          </AppLink>
        </div>
      </div>
    </section>
  );
}
