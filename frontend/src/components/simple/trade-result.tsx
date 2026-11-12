"use client";

import { useEffect, useMemo, useState } from "react";
import type { Address } from "viem";
import { PracticeMark } from "@/components/network/practice-mark";
import { useApp } from "@/components/providers";
import { Sheet } from "@/components/ui/sheet";
import { useLocalStore } from "@/hooks/use-local-store";
import type { LogFeedHandle } from "@/hooks/use-log-feed";
import { closedTrades, type ClosedTrade } from "@/lib/aggregate";
import type { EngineEvent } from "@/lib/events";
import { summarizeClose, type CloseHow, type CloseSummary } from "@/lib/first-trade";
import { fmtDuration, fmtPrice, fmtUsdc } from "@/lib/format";
import type { Instrument } from "@/lib/instruments";
import { journalKey, saveEntry } from "@/lib/journal";
import { absDiff, ratio } from "@/lib/math";
import { movePct, simpleName } from "@/lib/simple";
import { toast } from "@/lib/toasts";
import { memoryKey, seenCloses } from "@/lib/trade-memory";

export type TradeResultData = { trade: ClosedTrade; summary: CloseSummary };

const blockOf = (t: ClosedTrade) => Number(t.id.split("-")[0]) || 0;

/** The order that ended the trade tells how: its stop, its take-profit, or a cash-out; or no order, a liquidation. */
function howClosed(t: ClosedTrade, events: readonly EngineEvent[]): CloseHow {
  if (t.liquidated) return "liquidated";
  if (t.orderId === undefined) return "cashed-out";
  const order = events.find((e) => e.type === "orderCreated" && e.orderId === t.orderId);
  if (order?.type === "orderCreated" && order.orderType === 2) return "stop";
  if (order?.type === "orderCreated" && order.orderType === 1) return "take-profit";
  return "cashed-out";
}

/** Keeper executions the trade paid for: the market open, the order that closed it and, on a liquidation, the bracket
 *  orders whose escrow went to the vault. */
function keeperOrders(t: ClosedTrade, events: readonly EngineEvent[]): number {
  const open = t.openTx ? events.find((e) => e.type === "open" && e.tx === t.openTx) : undefined;
  let n = (open?.type === "open" && open.orderId !== undefined ? 1 : 0) + (t.orderId !== undefined ? 1 : 0);
  if (t.liquidated && t.openTx) n += events.filter((e) => e.type === "orderCreated" && e.tx === t.openTx && (e.orderType === 1 || e.orderType === 2)).length;
  return n;
}

/**
 * The newest close whose result the trader has not seen yet, in net terms. The first time an account is seen here,
 * whatever it closed before counts as seen: results are for trades that close from now on. Kept per chain and
 * account, by block, so a reload does not show a result twice.
 */
export function useTradeResult(feed: LogFeedHandle, account: Address | undefined, executionFee: bigint | undefined, maxProfitMultiple: bigint) {
  const { config: cfg } = useApp();
  const [seen, setSeen] = useLocalStore(seenCloses);
  const closed = useMemo(() => closedTrades(feed.events, maxProfitMultiple), [feed.events, maxProfitMultiple]);
  const key = account ? memoryKey(cfg.chainId, account) : null;
  const ready = feed.status.phase === "live" && feed.status.pending === 0;
  const newestBlock = closed[0] ? blockOf(closed[0]) : 0;

  useEffect(() => {
    if (!key || !ready || seen[key] !== undefined) return;
    setSeen((map) => (map[key] !== undefined ? map : { ...map, [key]: newestBlock }));
  }, [key, ready, newestBlock, seen, setSeen]);

  const latest = key && seen[key] !== undefined && closed[0] && blockOf(closed[0]) > seen[key] ? closed[0] : null;
  const result = useMemo<TradeResultData | null>(
    () =>
      latest && executionFee !== undefined
        ? { trade: latest, summary: summarizeClose(latest, { executionFee, keeperOrders: keeperOrders(latest, feed.events), how: howClosed(latest, feed.events) }) }
        : null,
    [latest, executionFee, feed.events],
  );
  const acknowledge = () => {
    if (!key || !latest) return;
    const block = blockOf(latest);
    setSeen((map) => ({ ...map, [key]: Math.max(map[key] ?? 0, block) }));
  };
  return { result, acknowledge };
}

/** "−$4.10": dollars with a real minus sign, from 6-decimal collateral units. */
export function dollars(value: bigint, sign = true): string {
  const text = `$${fmtUsdc(value < 0n ? -value : value)}`;
  if (!sign || value === 0n) return text;
  return `${value < 0n ? "−" : "+"}${text}`;
}

const HOW: Record<CloseHow, string> = {
  stop: "Your stop at half closed it, as planned.",
  "take-profit": "Your take-profit closed it.",
  "cashed-out": "You cashed out.",
  liquidated: "It closed on its own: the price reached the fuse, and what you put in is gone.",
};

/**
 * The result of a close, said once and in net terms: after trading fees and keeper fees, so a trade whose price move
 * was positive but whose fees were not reads as the loss it is. No confetti, no "trade again": after a loss the next
 * step offered is a review.
 */
export function TradeResult({ data, instrument, onReview, onDone }: { data: TradeResultData; instrument: Instrument | undefined; onReview: () => void; onDone: () => void }) {
  const { summary: s } = data;
  const name = instrument ? simpleName(instrument) : "Your trade";
  const loss = s.outcome === "loss";
  const fees = s.tradingFees + s.keeperFees;
  return (
    <section className="mb-6 rounded-[18px] border border-line bg-panel p-4" aria-labelledby="simple-result-title" data-testid="simple-result" data-outcome={s.outcome}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h2 id="simple-result-title" className="s-name text-[1.0625rem]">
          {name} closed
        </h2>
        <PracticeMark />
      </div>
      <p className={`s-display mt-1 text-[2rem] ${loss ? "text-short" : "text-text"}`} data-testid="simple-result-net">
        {s.outcome === "even" ? "$0.00" : dollars(s.net)}
      </p>
      <p className="text-[0.8125rem] text-muted">
        {s.outcome === "even" ? "Even, " : loss ? "Lost, " : "Made, "}after {dollars(fees, false)} in fees
        {s.keeperFees > 0n ? ` (${dollars(s.keeperFees, false)} of them to keepers)` : ""}. {HOW[s.how]}
      </p>
      <div className="mt-3 flex flex-wrap gap-2">
        <button type="button" className={loss ? "h-10 rounded-[12px] bg-text px-4 text-sm font-semibold text-panel" : "s-choice h-10 px-4 text-sm"} onClick={onReview} data-testid="simple-review">
          Review this trade
        </button>
        <button type="button" className="h-10 px-3 text-sm text-muted underline-offset-2 hover:text-text hover:underline" onClick={onDone} data-testid="simple-result-done">
          Done
        </button>
      </div>
    </section>
  );
}

/**
 * Review: what happened, in numbers, and one question (did you understand what you risked?). A note goes to the
 * trade journal, under Portfolio, where the trader's other reviews are.
 */
export function TradeReviewSheet({ data, instrument, onClose }: { data: TradeResultData; instrument: Instrument | undefined; onClose: () => void }) {
  const { config: cfg } = useApp();
  const { trade: t, summary: s } = data;
  const [understood, setUnderstood] = useState<"yes" | "unsure" | null>(null);
  const [note, setNote] = useState("");
  const dp = instrument?.priceDecimals ?? 2;
  const move = t.entry && t.entry > 0n ? ratio(absDiff(t.exit, t.entry), t.entry) : null;
  const moved = t.entry === null ? null : t.exit >= t.entry ? "rose" : "fell";
  const name = instrument ? simpleName(instrument) : "This market";

  const save = () => {
    const tags = ["Review", ...(understood === "unsure" ? ["Not sure of the risk"] : [])];
    saveEntry(journalKey(cfg.chainId, cfg.perpEngine, t.id), note, tags);
    toast("ok", "Saved to your journal", "Find it under Portfolio, with the trade.");
    onClose();
  };

  const rows: [string, string][] = [
    ["Way and leverage", `${t.isLong === null ? "—" : t.isLong ? "Up" : "Down"}${t.leverage !== null ? ` at ${t.leverage >= 10 ? t.leverage.toFixed(0) : t.leverage.toFixed(1)}x` : ""}`],
    ["Put in", t.margin !== null ? dollars(t.margin, false) : "—"],
    ["Entry to exit", t.entry !== null ? `${fmtPrice(t.entry, dp)} to ${fmtPrice(t.exit, dp)}` : fmtPrice(t.exit, dp)],
    ["Held for", t.openTime !== null ? fmtDuration(Math.max(0, t.closeTime - t.openTime)) : "—"],
    ["Price move, before fees", dollars(s.priceResult)],
    ["Trading fees", dollars(s.tradingFees, false)],
    ["Keeper fees", dollars(s.keeperFees, false)],
    ["Net result", dollars(s.net)],
  ];

  return (
    <Sheet title={`Review: ${name}`} description={`${move !== null && moved ? `${name} ${moved} ${movePct(move)} while you held it. ` : ""}${HOW[s.how]}`} onClose={onClose} testId="simple-review-sheet">
      <div className="grid gap-4 text-[0.8125rem]">
        <dl className="grid gap-1.5">
          {rows.map(([label, value]) => (
            <div key={label} className="flex justify-between gap-3">
              <dt className="text-muted">{label}</dt>
              <dd className={`s-num text-right ${label === "Net result" ? (s.outcome === "loss" ? "font-semibold text-short" : "font-semibold") : ""}`}>{value}</dd>
            </div>
          ))}
        </dl>
        <PracticeMark className="justify-self-start" />

        <div>
          <p className="font-medium">Did you understand what you could lose before you traded?</p>
          <div className="mt-2 grid grid-cols-2 gap-2" role="group" aria-label="Did you understand what you could lose?">
            <button type="button" className="s-choice h-10" aria-pressed={understood === "yes"} onClick={() => setUnderstood("yes")} data-testid="review-understood">
              Yes
            </button>
            <button type="button" className="s-choice h-10" aria-pressed={understood === "unsure"} onClick={() => setUnderstood("unsure")} data-testid="review-unsure">
              Not sure
            </button>
          </div>
          {understood === "unsure" ? (
            <p className="mt-2 text-xs text-muted" data-testid="review-explainer">
              Before you trade, &ldquo;Most you can lose&rdquo; is the whole worst case: what you put in plus fees. The fuse shows how far the price can move against you
              before the trade closes on its own, and the stop at half closes it earlier, keeping about half.
            </p>
          ) : null}
        </div>

        <label className="block">
          <span className="field-label">What did you see, and what would you do the same or differently?</span>
          <textarea className="field min-h-[5.5rem] w-full p-2" value={note} onChange={(event) => setNote(event.target.value)} maxLength={2_000} data-testid="review-note" />
        </label>
        <div className="flex flex-wrap gap-2">
          <button type="button" className="btn btn-primary" onClick={save} data-testid="review-save">
            Save to my journal
          </button>
          <button type="button" className="btn btn-ghost" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </Sheet>
  );
}
