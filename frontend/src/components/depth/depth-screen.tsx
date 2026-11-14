"use client";

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useSearchParams } from "next/navigation";
import { AppLink } from "@/components/app-link";
import { TxStatus } from "@/components/tx-status";
import { useAccountData, type OrderRow, type PositionView } from "@/hooks/use-account-data";
import { useTradeContext } from "@/hooks/use-action-context";
import { useDepthFeeds, VENUE_SYMBOLS, type Flow, type DepthSnapshot, type Underlying } from "@/hooks/use-depth-feeds";
import { useHyperliquid, type PerpContext } from "@/hooks/use-hyperliquid";
import { useKeeperStatus, type KeeperHealth } from "@/hooks/use-keeper-status";
import { useLocalStore } from "@/hooks/use-local-store";
import { useMarketData } from "@/hooks/use-market-data";
import { useTx } from "@/hooks/use-tx";
import { useAccountView } from "@/hooks/use-wallet";
import { ORDER_TYPE, submitTrigger } from "@/lib/actions";
import {
  depthBaseOf,
  depthWithin,
  ladder,
  liquidationDistanceBp,
  marksAt,
  roomBp,
  sigma1sBp,
  stepFor,
  touchProbability,
  VENUES,
  type LadderMark,
  type LadderRow,
  type Venue,
} from "@/lib/depth";
import { UserFacingError } from "@/lib/errors";
import { feedMeta } from "@/lib/feeds";
import { closeFlow } from "@/lib/flows";
import { fmtPrice, fmtUsdc } from "@/lib/format";
import { isSettled, type Instrument } from "@/lib/instruments";
import { LIQUIDATION_THRESHOLD_BPS, positionTerms } from "@/lib/math";
import { valuePosition } from "@/lib/position";
import { tradeSettings } from "@/lib/storage";

type UnderlyingInfo = { key: Underlying; label: string; hl: string | null; dp: number; bigPrintUsd: number; note?: string };

const UNDERLYINGS: readonly UnderlyingInfo[] = [
  { key: "BTC", label: "Bitcoin", hl: "BTC", dp: 1, bigPrintUsd: 100_000 },
  { key: "ETH", label: "Ether", hl: "ETH", dp: 2, bigPrintUsd: 50_000 },
  { key: "SOL", label: "Solana", hl: "SOL", dp: 3, bigPrintUsd: 25_000 },
  { key: "XAU", label: "Gold", hl: "PAXG", dp: 2, bigPrintUsd: 10_000, note: "Gold is priced from PAXG, the gold token, on these exchanges: the same source the oracle uses." },
  { key: "EUR", label: "Euro", hl: null, dp: 5, bigPrintUsd: 50_000, note: "Coinbase lists no EUR/USD book; the oracle prices the euro from Kraken and Bitstamp." },
];

const LEVERAGES = [100, 500, 1000, 2000, 5000] as const;
/** One-second samples of the median needed before the view estimates how fast the market moves. */
const MIN_SAMPLES = 60;

const VENUE_LABEL: Record<Venue, string> = { coinbase: "Coinbase", kraken: "Kraken", bitstamp: "Bitstamp" };
/** Each exchange's hue as a class (theme tokens --color-venue-*). */
const VENUE_BG: Record<Venue, string> = { coinbase: "bg-venue-coinbase", kraken: "bg-venue-kraken", bitstamp: "bg-venue-bitstamp" };
const MARK_TEXT: Record<LadderMark["tone"], string> = { short: "text-short", warn: "text-warn", long: "text-long", muted: "text-muted" };
const MARK_LINE: Record<LadderMark["tone"], string> = { short: "var(--color-short)", warn: "var(--color-warn)", long: "var(--color-long)", muted: "var(--color-faint)" };
const MARK_RANK: Record<LadderMark["tone"], number> = { short: 3, warn: 2, long: 1, muted: 0 };

type LatencySummary = { n?: number; p50Ms?: number | null; p95Ms?: number | null };

/** The keeper's health fields the depth view reads, beyond the basic status type. */
type KeeperDetail = KeeperHealth & {
  latency?: { fill?: LatencySummary; liquidation?: LatencySummary; discovery?: LatencySummary };
  noise?: Record<string, { sd1sBp?: number; etaAcBp?: number; etaSigBp?: number } | undefined>;
  guard?: { enabled?: boolean; markets?: Record<string, { tripped?: boolean; until?: number | null } | undefined> };
};

// ── Formatting (floats: these are exchange prices, not on-chain amounts) ──
const fmtNum = (x: number | null | undefined, dp: number) => (x === null || x === undefined || !Number.isFinite(x) ? "—" : x.toLocaleString("en-US", { minimumFractionDigits: dp, maximumFractionDigits: dp }));
const fmtBp = (x: number | null | undefined, dp = 1, sign = false) => (x === null || x === undefined || !Number.isFinite(x) ? "—" : `${sign && x > 0 ? "+" : ""}${x.toFixed(dp)} bp`);
const fmtUsd = (x: number | null | undefined, sign = false) => {
  if (x === null || x === undefined || !Number.isFinite(x)) return "—";
  const a = Math.abs(x);
  const s = x < 0 ? "−" : sign && x > 0 ? "+" : "";
  if (a >= 1e9) return `${s}$${(a / 1e9).toFixed(2)}B`;
  if (a >= 1e6) return `${s}$${(a / 1e6).toFixed(2)}M`;
  if (a >= 1e3) return `${s}$${(a / 1e3).toFixed(1)}k`;
  return `${s}$${a.toFixed(0)}`;
};
/** Odds as a percentage, never a flat 0% or 100%: a minute of calm does not make a move impossible. */
const fmtOdds = (p: number | null | undefined) => (p === null || p === undefined || !Number.isFinite(p) ? "—" : p < 0.01 ? "under 1%" : p > 0.99 ? "over 99%" : `${Math.round(p * 100)}%`);
const fmtPct = (x: number | null | undefined, dp = 0, sign = false) => (x === null || x === undefined || !Number.isFinite(x) ? "—" : `${sign && x > 0 ? "+" : x < 0 ? "−" : ""}${Math.abs(x * 100).toFixed(dp)}%`);
const fmtSize = (x: number) => (x >= 100 ? x.toFixed(0) : x >= 1 ? x.toFixed(2) : x >= 0.01 ? x.toFixed(3) : x > 0 ? x.toFixed(4) : "");
const tone = (x: number | null | undefined) => (x === null || x === undefined || x === 0 ? "" : x > 0 ? "text-long" : "text-short");
const oddsTone = (p: number | null) => (p === null ? "" : p > 0.5 ? "text-short" : p > 0.2 ? "text-warn" : "");
/** An 18-decimal on-chain price as a float, for placing it on the exchanges' ladder. */
const toFloat = (x: bigint) => Number(x) / 1e18;

/** Our markets on an underlying: its own feed, no crosses. */
function marketsOn(instruments: readonly Instrument[], key: Underlying): Instrument[] {
  return instruments.filter((i) => depthBaseOf(feedMeta(i.feedId)?.base, i.quoteFeedId !== null) === key);
}

/** The loss threshold a position at `leverage` takes on the market (its band's; 90% without bands). */
function thresholdAt(m: Instrument | undefined, leverage: number): number {
  if (!m) return Number(LIQUIDATION_THRESHOLD_BPS);
  const margin = 1_000_000n;
  return positionTerms(m.bands, margin * BigInt(leverage), margin, { defaultShareBps: 0 }).liquidationThresholdBps;
}

/** One of the viewed account's positions, with its levels as floats for the ladder and its room in basis points. */
type Held = {
  view: PositionView;
  instrument: Instrument;
  mark: bigint | null;
  pnl: bigint | null;
  roe: number | null;
  leverage: number;
  entry: number;
  liq: number | null;
  stop: number | null;
  target: number | null;
  /** From the mark: room to liquidation, room to the stop, and how far the take-profit still is. */
  liqRoomBp: number | null;
  stopRoomBp: number | null;
  targetGapBp: number | null;
  closing: boolean;
};

function triggerOf(orders: readonly OrderRow[], id: bigint): bigint | null {
  if (id === 0n) return null;
  return orders.find((o) => o.id === id)?.order.triggerPrice ?? null;
}

function Panel({ title, aside, children, className = "", testId }: { title: ReactNode; aside?: ReactNode; children: ReactNode; className?: string; testId?: string }) {
  return (
    <section className={`panel min-w-0 ${className}`} data-testid={testId}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 border-b border-line px-3 py-2">
        <h2 className="panel-title">{title}</h2>
        {aside ? <div className="text-xs text-faint">{aside}</div> : null}
      </div>
      {children}
    </section>
  );
}

function Stat({ label, value, sub, valueTone = "", testId }: { label: string; value: ReactNode; sub?: ReactNode; valueTone?: string; testId?: string }) {
  return (
    <div className="min-w-0 px-3 py-2.5" data-testid={testId}>
      <dt className="truncate text-xs text-muted">{label}</dt>
      <dd className={`num mt-0.5 truncate text-[1.0625rem] ${valueTone}`}>{value}</dd>
      {sub ? <dd className="truncate text-2xs text-faint">{sub}</dd> : null}
    </div>
  );
}

function Segmented<T extends string | number>({ label, options, value, onChange, render }: { label: string; options: readonly T[]; value: T; onChange: (v: T) => void; render: (v: T) => ReactNode }) {
  return (
    <div className="segmented max-w-full" role="group" aria-label={label}>
      {options.map((o) => (
        <button key={String(o)} type="button" className="px-2.5" aria-pressed={o === value} onClick={() => onChange(o)}>
          {render(o)}
        </button>
      ))}
    </div>
  );
}

/** The merged ladder: asks above, bids below, each bucket's size split by venue; the trader's levels marked on it. */
function Ladder({ rows, dp, median, marks }: { rows: LadderRow[]; dp: number; median: number | null; marks: readonly LadderMark[] }) {
  const top = Math.max(1e-12, ...rows.map((r) => Math.max(r.bidTotal, r.askTotal)));
  const step = rows.length > 1 ? rows[0]!.price - rows[1]!.price : 0;
  return (
    <div className="num text-[0.75rem]" role="table" aria-label="Order book across Coinbase, Kraken and Bitstamp">
      <div className="grid grid-cols-[1fr_auto_1fr] gap-2 border-b border-line px-3 py-1.5 text-2xs text-faint" role="row">
        <span role="columnheader">Bids</span>
        <span role="columnheader" className="text-center">
          Price
        </span>
        <span role="columnheader" className="text-right">
          Asks
        </span>
      </div>
      {rows.map((r) => {
        const isMid = median !== null && median >= r.price - step / 2 && median < r.price + step / 2;
        const here = marksAt(marks, r.price, step).sort((a, b) => MARK_RANK[b.tone] - MARK_RANK[a.tone]);
        const line = here[0] ? MARK_LINE[here[0].tone] : null;
        return (
          <div
            key={r.price}
            role="row"
            className={`relative grid grid-cols-[1fr_auto_1fr] items-center gap-2 px-3 ${isMid ? "bg-raised" : ""}`}
            style={{ height: "1.15rem", boxShadow: line ? `inset 0 -2px 0 ${line}` : undefined }}
            data-mark={here.map((m) => m.label).join(" ") || undefined}
          >
            <div className="flex h-3 items-center justify-end gap-1.5" role="cell">
              <span className="text-faint">{fmtSize(r.bidTotal)}</span>
              <span className="flex h-full justify-end" style={{ width: `${(r.bidTotal / top) * 70}%` }}>
                {VENUES.map((v) => (r.bids[v] > 0 ? <span key={v} className={`${VENUE_BG[v]} opacity-85`} style={{ width: `${(r.bids[v] / r.bidTotal) * 100}%` }} /> : null))}
              </span>
            </div>
            <span role="cell" className={`min-w-24 whitespace-nowrap text-center ${r.bidTotal > 0 && r.askTotal === 0 ? "text-long" : r.askTotal > 0 && r.bidTotal === 0 ? "text-short" : "text-muted"}`}>
              {fmtNum(r.price, dp)}
              {here.map((m, i) => (
                <span key={`${m.label}-${i}`} className={`ml-1 ${MARK_TEXT[m.tone]}`}>
                  {m.label}
                </span>
              ))}
            </span>
            <div className="flex h-3 items-center gap-1.5" role="cell">
              <span className="flex h-full" style={{ width: `${(r.askTotal / top) * 70}%` }}>
                {VENUES.map((v) => (r.asks[v] > 0 ? <span key={v} className={`${VENUE_BG[v]} opacity-85`} style={{ width: `${(r.asks[v] / r.askTotal) * 100}%` }} /> : null))}
              </span>
              <span className="text-faint">{fmtSize(r.askTotal)}</span>
            </div>
          </div>
        );
      })}
    </div>
  );
}

/** The last 15 minutes of the median, with the trader's levels (or the planned liquidation) drawn across it. */
function MedianSpark({ mids, marks, dp }: { mids: number[]; marks: readonly LadderMark[]; dp: number }) {
  const w = 320;
  const h = 92;
  if (mids.length < 3) return <p className="px-3 py-6 text-center text-xs text-faint">Collecting a few seconds of prices…</p>;
  // Levels far off the recent range would flatten the line; those beyond 4x its span are left to the ladder's note.
  const lo0 = Math.min(...mids);
  const hi0 = Math.max(...mids);
  const reach = Math.max(hi0 - lo0, hi0 * 2e-4) * 4;
  const shown = marks.filter((m) => m.price >= lo0 - reach && m.price <= hi0 + reach);
  const pool = [...mids, ...shown.map((m) => m.price)];
  const lo = Math.min(...pool);
  const hi = Math.max(...pool);
  const span = hi - lo || hi * 1e-6;
  const y = (p: number) => h - 6 - ((p - lo) / span) * (h - 12);
  const x = (i: number) => (i / (mids.length - 1)) * w;
  const d = mids.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(p).toFixed(1)}`).join("");
  const last = mids[mids.length - 1]!;
  return (
    <div className="px-3 py-2">
      <svg viewBox={`0 0 ${w} ${h}`} className="h-24 w-full" role="img" aria-label={`Median price over the last ${Math.round(mids.length / 60)} minutes, now ${fmtNum(last, dp)}`}>
        {shown.map((m, i) => (
          <g key={`${m.label}-${m.price}-${i}`}>
            <line x1="0" x2={w} y1={y(m.price)} y2={y(m.price)} stroke={MARK_LINE[m.tone]} strokeDasharray="4 3" strokeWidth="1" />
            <text x={w - 2} y={y(m.price) - 3} textAnchor="end" fontSize="9" fill={MARK_LINE[m.tone]}>
              {m.label} {fmtNum(m.price, dp)}
            </text>
          </g>
        ))}
        <path d={d} fill="none" stroke="var(--color-accent)" strokeWidth="1.5" />
        <circle cx={x(mids.length - 1)} cy={y(last)} r="2.5" fill="var(--color-accent)" />
      </svg>
      <div className="num flex justify-between text-2xs text-faint">
        <span>{Math.round(mids.length / 60) || "<1"} min ago</span>
        <span>
          {fmtNum(lo, dp)} – {fmtNum(hi, dp)}
        </span>
        <span>now</span>
      </div>
    </div>
  );
}

function FlowBar({ label, flow }: { label: string; flow: Flow }) {
  const total = flow.buyUsd + flow.sellUsd;
  const buyShare = total > 0 ? flow.buyUsd / total : 0.5;
  return (
    <div className="grid gap-1">
      <div className="flex justify-between text-xs">
        <span className="text-muted">{label}</span>
        <span className={`num ${tone(flow.deltaUsd)}`}>{fmtUsd(flow.deltaUsd, true)}</span>
      </div>
      <div className="flex h-1.5 overflow-hidden rounded-full bg-raised" aria-hidden="true">
        <span className="bg-long" style={{ width: `${buyShare * 100}%` }} />
        <span className="bg-short" style={{ width: `${(1 - buyShare) * 100}%` }} />
      </div>
      <div className="num flex justify-between text-2xs text-faint">
        <span>bought {fmtUsd(flow.buyUsd)}</span>
        <span>sold {fmtUsd(flow.sellUsd)}</span>
      </div>
    </div>
  );
}

function Tape({ feed, dp, bigPrintUsd }: { feed: DepthSnapshot; dp: number; bigPrintUsd: number }) {
  const rows = feed.trades.slice(-60).reverse();
  return (
    <div className="max-h-[34rem] overflow-auto" data-testid="depth-tape">
      <table className="data-table num text-[0.75rem]">
        <thead className="sticky top-0 bg-panel">
          <tr>
            <th>Time</th>
            <th>Venue</th>
            <th className="r">Price</th>
            <th className="r">Size</th>
            <th className="r">Value</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((t, i) => {
            const usd = t.price * t.size;
            const big = usd >= bigPrintUsd;
            return (
              <tr key={`${t.t}-${t.venue}-${i}`} className={big ? "bg-raised font-semibold" : ""}>
                <td className="text-faint">{new Date(t.t).toISOString().slice(11, 21)}</td>
                <td title={VENUE_LABEL[t.venue]}>
                  <span className={`inline-block h-2 w-2 rounded-full align-middle ${VENUE_BG[t.venue]}`} aria-hidden="true" />{" "}
                  <span className="hidden text-muted sm:inline">{VENUE_LABEL[t.venue]}</span>
                  <span className="sr-only sm:hidden">{VENUE_LABEL[t.venue]}</span>
                </td>
                <td className={`r ${t.side === "buy" ? "text-long" : "text-short"}`}>{fmtNum(t.price, dp)}</td>
                <td className="r">{fmtSize(t.size)}</td>
                <td className="r">{fmtUsd(usd)}</td>
              </tr>
            );
          })}
          {rows.length === 0 ? (
            <tr>
              <td colSpan={5} className="py-6 text-center text-faint">
                Waiting for trades…
              </td>
            </tr>
          ) : null}
        </tbody>
      </table>
    </div>
  );
}

/**
 * The viewed account's positions on this underlying: each level and how much room the market has before reaching it,
 * in basis points and in typical minutes, with the controls a fast market calls for (close, close half, stop to entry).
 */
function YourPositions({
  held,
  dp,
  sigma,
  minuteMoveBp,
  canTrade,
  busy,
  onClose,
  onStopToEntry,
}: {
  held: readonly Held[];
  dp: number;
  sigma: number | null;
  minuteMoveBp: number | null;
  canTrade: boolean;
  busy: boolean;
  onClose: (h: Held, half: boolean) => void;
  onStopToEntry: (h: Held) => void;
}) {
  return (
    <ul className="divide-y divide-line">
      {held.map((h) => {
        const pos = h.view.position;
        const odds = h.liqRoomBp !== null && sigma !== null ? touchProbability(Math.max(0, h.liqRoomBp), sigma, 60) : null;
        const minutes = h.liqRoomBp !== null && minuteMoveBp ? h.liqRoomBp / minuteMoveBp : null;
        const stopPastLiq = h.stop !== null && h.liq !== null && (pos.isLong ? h.stop <= h.liq : h.stop >= h.liq);
        // Moving the stop to the entry is offered once the market has moved the position's way past it, and only
        // when it tightens the stop.
        const entryIsSafe = h.mark !== null && (pos.isLong ? h.mark > pos.entryPrice : h.mark < pos.entryPrice);
        const stopLooser = h.stop === null || (pos.isLong ? h.stop < h.entry : h.stop > h.entry);
        const canStopToEntry = canTrade && !h.closing && entryIsSafe && stopLooser && !isSettled(h.instrument);
        return (
          <li key={h.view.key} className="grid gap-x-4 gap-y-2 px-3 py-2.5 sm:grid-cols-2 xl:grid-cols-[minmax(0,1.1fr)_repeat(3,minmax(0,1fr))_auto]" data-testid={`depth-position-${h.instrument.symbol}`}>
            <div className="min-w-0">
              <p className="flex flex-wrap items-baseline gap-x-2">
                <span className="font-semibold">{h.instrument.symbol}</span>
                <span className={`text-xs ${pos.isLong ? "text-long" : "text-short"}`}>
                  {pos.isLong ? "Long" : "Short"} {Math.round(h.leverage).toLocaleString("en-US")}x
                </span>
                {h.closing ? <span className="tag" data-tone="warn">closing</span> : null}
              </p>
              <p className="num text-xs text-muted">
                entry {fmtPrice(pos.entryPrice, dp)}, now {h.mark !== null ? fmtPrice(h.mark, dp) : "—"}
              </p>
              <p className={`num text-sm ${h.pnl === null ? "" : h.pnl >= 0n ? "text-long" : "text-short"}`}>
                {h.pnl !== null ? `${fmtUsdc(h.pnl, 2, { sign: true })} (${fmtPct(h.roe, 1, true)})` : "—"}
              </p>
            </div>
            <dl className="min-w-0 text-xs">
              <dt className="text-muted">Liquidation</dt>
              <dd className="num text-short">{h.liq !== null ? fmtNum(h.liq, dp) : "none"}</dd>
              <dd className="num">
                <span className={oddsTone(odds)}>{h.liqRoomBp !== null ? `${fmtBp(Math.max(0, h.liqRoomBp), 1)} of room` : "—"}</span>
                {minutes !== null ? <span className="text-faint">, {minutes < 10 ? minutes.toFixed(1) : Math.round(minutes)}x a typical minute</span> : null}
              </dd>
              {odds !== null ? <dd className={`num ${oddsTone(odds) || "text-faint"}`}>{fmtOdds(odds)} odds the market gets there within a minute</dd> : null}
            </dl>
            <dl className="min-w-0 text-xs">
              <dt className="text-muted">Stop-loss</dt>
              {h.stop !== null ? (
                <>
                  <dd className="num text-warn">{fmtNum(h.stop, dp)}</dd>
                  <dd className="num text-faint">{fmtBp(h.stopRoomBp, 1)} away</dd>
                  {stopPastLiq ? <dd className="text-short">Past liquidation: liquidation would come first.</dd> : null}
                </>
              ) : (
                <dd className="text-faint">None. Liquidation is the only exit on the way down.</dd>
              )}
            </dl>
            <dl className="min-w-0 text-xs">
              <dt className="text-muted">Take-profit</dt>
              {h.target !== null ? (
                <>
                  <dd className="num text-long">{fmtNum(h.target, dp)}</dd>
                  <dd className="num text-faint">{fmtBp(h.targetGapBp, 1)} to go</dd>
                </>
              ) : (
                <dd className="text-faint">None</dd>
              )}
            </dl>
            <div className="flex flex-wrap items-start gap-1.5 sm:col-span-2 xl:col-span-1 xl:justify-end">
              {canTrade ? (
                <>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={busy || !canStopToEntry}
                    onClick={() => onStopToEntry(h)}
                    title={canStopToEntry ? "Moves the stop-loss to your entry: if the market turns back, the position closes about flat." : "Offered once the price has moved your way past your entry."}
                    data-testid="depth-stop-entry"
                  >
                    Stop to entry
                  </button>
                  <button type="button" className="btn btn-sm" disabled={busy || h.closing} onClick={() => onClose(h, true)} data-testid="depth-close-half">
                    Close half
                  </button>
                  <button type="button" className="btn btn-sm" disabled={busy || h.closing} onClick={() => onClose(h, false)} data-testid="depth-close">
                    Close
                  </button>
                </>
              ) : null}
              <AppLink route="trade" params={{ market: h.instrument.symbol }} className="btn btn-ghost btn-sm">
                Edit in the terminal
              </AppLink>
            </div>
          </li>
        );
      })}
    </ul>
  );
}

export function DepthScreen() {
  const { instruments, byId, prices, params } = useMarketData();
  const keeper = useKeeperStatus();
  const hl = useHyperliquid();
  const searchParams = useSearchParams();
  const view = useAccountView();
  const account = useAccountData(view.address);
  const actionContext = useTradeContext();
  const tx = useTx({ autoDismissMs: 12_000 });
  const [settings] = useLocalStore(tradeSettings);
  const [key, setKey] = useState<Underlying>("BTC");
  const [chosenLeverage, setLeverage] = useState<number>(1000);
  const [isLong, setIsLong] = useState(true);
  const info = UNDERLYINGS.find((u) => u.key === key)!;
  const feed = useDepthFeeds(key);
  const ours = useMemo(() => marketsOn(instruments, key), [instruments, key]);
  const turbo = ours.find((m) => m.upside);
  const maxLev = Math.max(0, ...ours.map((m) => m.maxLeverageNow));
  const keeperDetail = keeper.data as KeeperDetail | undefined;
  // The leverages our markets on this underlying allow right now; the choice falls back to the highest of them.
  const leverageOptions = LEVERAGES.filter((l) => l <= Math.max(100, maxLev));
  const leverage = (leverageOptions as readonly number[]).includes(chosenLeverage) ? chosenLeverage : (leverageOptions[leverageOptions.length - 1] ?? 100);

  // Every open position of the viewed account on a market these books price.
  const positions = account.data?.positions;
  const orders = account.data?.orders;
  const allHeld = useMemo<Held[]>(() => {
    const out: Held[] = [];
    for (const v of positions ?? []) {
      const instrument = byId.get(v.position.priceId.toLowerCase());
      if (!instrument || !depthBaseOf(feedMeta(instrument.feedId)?.base, instrument.quoteFeedId !== null)) continue;
      const mark = prices.get(instrument.id)?.mark ?? null;
      const value = valuePosition(v, mark, params?.maxProfitMultiple ?? 10n);
      const stopRaw = triggerOf(orders ?? [], v.position.slOrderId);
      const targetRaw = triggerOf(orders ?? [], v.position.tpOrderId);
      const markF = mark !== null ? toFloat(mark) : null;
      const liq = value.liquidationPrice !== null ? toFloat(value.liquidationPrice) : null;
      const stop = stopRaw !== null ? toFloat(stopRaw) : null;
      const target = targetRaw !== null ? toFloat(targetRaw) : null;
      out.push({
        view: v,
        instrument,
        mark,
        pnl: value.pnl,
        roe: value.roe,
        leverage: value.leverage,
        entry: toFloat(v.position.entryPrice),
        liq,
        stop,
        target,
        liqRoomBp: markF !== null && liq !== null ? roomBp(markF, liq, v.position.isLong) : null,
        stopRoomBp: markF !== null && stop !== null ? roomBp(markF, stop, v.position.isLong) : null,
        targetGapBp: markF !== null && target !== null ? -roomBp(markF, target, v.position.isLong) : null,
        closing: v.position.closeOrderId !== 0n,
      });
    }
    return out;
  }, [positions, orders, byId, prices, params]);
  const held = allHeld.filter((h) => depthBaseOf(feedMeta(h.instrument.feedId)?.base, false) === key);
  const elsewhere = [...new Set(allHeld.map((h) => depthBaseOf(feedMeta(h.instrument.feedId)?.base, false)).filter((b): b is Underlying => b !== null && b !== key))];

  // Opens on the market a link names (?market=BTC-USD-TURBO or ?market=BTC); without one, on a market the trader holds.
  const wanted = searchParams.get("market");
  const picked = useRef(false);
  useEffect(() => {
    if (picked.current) return;
    if (wanted) {
      const direct = UNDERLYINGS.find((u) => u.key === wanted.toUpperCase());
      const m = instruments.find((i) => i.symbol === wanted);
      const base = direct?.key ?? (m ? depthBaseOf(feedMeta(m.feedId)?.base, m.quoteFeedId !== null) : null);
      if (direct || m) picked.current = true;
      if (base) setKey(base);
      return;
    }
    if (positions === undefined) return;
    picked.current = true;
    const first = allHeld[0];
    const base = first ? depthBaseOf(feedMeta(first.instrument.feedId)?.base, false) : null;
    if (base) setKey(base);
  }, [wanted, instruments, positions, allHeld]);

  const mid = feed.median;
  // A minute of samples before any reading: a few quiet seconds would put the odds of a move at zero.
  const sigma = feed.mids.length >= MIN_SAMPLES ? sigma1sBp(feed.mids.slice(-300)) : null;
  const minuteMoveBp = sigma !== null ? sigma * Math.sqrt(60) : null;
  const threshold = thresholdAt(turbo ?? ours[0], leverage);
  const liqBp = liquidationDistanceBp(leverage, threshold);
  const liqPrice = mid !== null ? mid * (1 + ((isLong ? -1 : 1) * liqBp) / 1e4) : null;
  const touch1m = sigma !== null ? touchProbability(liqBp, sigma, 60) : null;
  const depth10 = mid !== null ? depthWithin(feed.books, mid, 10) : null;

  // The trader's own levels when they hold a position here; otherwise the liquidation of the trade being planned.
  const marks: LadderMark[] = [];
  for (const h of held) {
    marks.push({ price: h.entry, label: "entry", tone: "muted" });
    if (h.target !== null) marks.push({ price: h.target, label: "target", tone: "long" });
    if (h.stop !== null) marks.push({ price: h.stop, label: "stop", tone: "warn" });
    if (h.liq !== null) marks.push({ price: h.liq, label: "liq", tone: "short" });
  }
  if (held.length === 0 && liqPrice !== null) marks.push({ price: liqPrice, label: "liq", tone: "short" });
  // The ladder's step fits the widest room on show, so the liquidation lands on it.
  const focusBp = held.length ? Math.max(liqBp / 4, ...held.map((h) => Math.abs(h.liqRoomBp ?? 0))) : liqBp;
  const step = mid !== null ? stepFor(mid, Math.max(0.5, focusBp / 18)) : 1;
  const rows = mid !== null ? ladder(feed.books, mid, step, 22) : [];
  const offLadder = rows.length ? marks.filter((m) => m.price > rows[0]!.price + step / 2 || m.price < rows[rows.length - 1]!.price - step / 2) : [];

  const change1m = feed.mids.length > 60 && mid !== null ? ((mid - feed.mids[feed.mids.length - 61]!) / feed.mids[feed.mids.length - 61]!) * 1e4 : null;
  const quotes = VENUES.filter((v) => VENUE_SYMBOLS[key][v]).map((v) => ({ venue: v, q: feed.quotes[v] ?? null, st: feed.status[v] }));
  const spreads = quotes.map((x) => x.q?.spreadBp).filter((s): s is number => s !== undefined && Number.isFinite(s));
  const perp: PerpContext | undefined = info.hl ? hl.data?.get(info.hl) : undefined;
  const noise = keeperDetail?.noise?.[key];
  const fill = keeperDetail?.latency?.fill;
  const seen = keeperDetail?.latency?.discovery;
  const busy = tx.state.phase === "working";
  const canTrade = view.canTrade && !view.watching;

  const close = (h: Held, half: boolean) => {
    if (!params) return;
    void tx.run(async (api) => {
      const ctx = actionContext(api);
      if (!ctx) throw new UserFacingError("Connect your wallet first.");
      await closeFlow(ctx, {
        instrument: h.instrument,
        view: h.view,
        reference: prices.get(h.instrument.id)?.reference ?? null,
        slippageBps: settings.slippageBps,
        executionFee: params.executionFee,
        balance: account.data?.balance,
        size: half ? h.view.position.size / 2n : undefined,
      });
      return half ? `Closing half of ${h.instrument.symbol} at the next price.` : `Closing ${h.instrument.symbol} at the next price.`;
    });
  };
  const stopToEntry = (h: Held) => {
    if (!params) return;
    const pos = h.view.position;
    void tx.run(async (api) => {
      const ctx = actionContext(api);
      if (!ctx) throw new UserFacingError("Connect your wallet first.");
      await submitTrigger(ctx, pos.priceId, ORDER_TYPE.StopLoss, pos.entryPrice, pos.slOrderId === 0n ? params.executionFee : 0n, `Stop to entry on ${h.instrument.symbol}`);
      return `Stop-loss on ${h.instrument.symbol} moved to your entry, ${fmtPrice(pos.entryPrice, h.instrument.priceDecimals)}.`;
    });
  };

  return (
    <main className="mx-auto w-full max-w-[1600px] px-3 py-4 sm:px-4" data-testid="depth">
      <header className="mb-3 flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0">
          <h1 className="wide text-xl">Market depth</h1>
          <p className="max-w-[72ch] text-ui text-muted">
            Live order books and trades from Coinbase, Kraken and Bitstamp. The oracle signs the median of these exchanges, so every price your position sees is
            set here: what moves these books moves your position.
          </p>
        </div>
        <div className="flex max-w-full flex-wrap items-center gap-2">
          <Segmented label="Market" options={UNDERLYINGS.map((u) => u.key)} value={key} onChange={setKey} render={(k) => UNDERLYINGS.find((u) => u.key === k)!.label} />
          <Segmented label="Leverage to plan for" options={leverageOptions as readonly number[]} value={leverage} onChange={setLeverage} render={(l) => `${l}x`} />
          <Segmented label="Side" options={["long", "short"] as const} value={isLong ? "long" : "short"} onChange={(s) => setIsLong(s === "long")} render={(s) => (s === "long" ? "Long" : "Short")} />
        </div>
      </header>
      {info.note ? <p className="mb-3 text-xs text-faint">{info.note}</p> : null}

      {held.length > 0 ? (
        <Panel
          title={view.watching ? `Positions on ${info.label}, watching` : `Your positions on ${info.label}`}
          aside={minuteMoveBp !== null ? `a typical minute here moves ${fmtBp(minuteMoveBp, 1)}` : "measuring how fast it moves…"}
          className="mb-3"
          testId="depth-positions"
        >
          <YourPositions held={held} dp={info.dp} sigma={sigma} minuteMoveBp={minuteMoveBp} canTrade={canTrade} busy={busy} onClose={close} onStopToEntry={stopToEntry} />
          {tx.state.phase !== "idle" ? <TxStatus state={tx.state} onDismiss={tx.reset} className="mx-3 mb-3" /> : null}
        </Panel>
      ) : elsewhere.length > 0 ? (
        <p className="mb-3 flex flex-wrap items-center gap-2 text-xs text-muted" data-testid="depth-elsewhere">
          {view.watching ? "This account holds" : "You hold"} positions on
          {elsewhere.map((b) => (
            <button key={b} type="button" className="btn btn-ghost btn-sm" onClick={() => setKey(b)}>
              {UNDERLYINGS.find((u) => u.key === b)!.label}
            </button>
          ))}
        </p>
      ) : null}

      <dl className="panel grid grid-cols-2 divide-line sm:grid-cols-4 xl:grid-cols-8 [&>*]:border-line [&>*:not(:last-child)]:border-r-0 xl:[&>*:not(:last-child)]:border-r" data-testid="depth-stats">
        <Stat label="Median of the venues" value={fmtNum(mid, info.dp)} sub={change1m !== null ? <span className={tone(change1m)}>{fmtBp(change1m, 1, true)} in a minute</span> : "the price the oracle signs"} testId="depth-median" />
        <Stat label="Tightest spread" value={spreads.length ? fmtBp(Math.min(...spreads), 2) : "—"} sub={spreads.length > 1 ? `widest ${fmtBp(Math.max(...spreads), 2)}` : undefined} />
        <Stat label="A typical minute" value={fmtBp(minuteMoveBp, 1)} sub={sigma !== null ? `${sigma.toFixed(2)} bp a second` : "measuring for a minute…"} />
        <Stat
          label={`Liquidation at ${leverage}x ${isLong ? "long" : "short"}`}
          value={fmtBp(liqBp, 1)}
          valueTone="text-short"
          sub={liqPrice !== null ? `at ${fmtNum(liqPrice, info.dp)}` : "a move this size against you"}
          testId="depth-liq"
        />
        <Stat
          label="Reached within a minute"
          value={fmtOdds(touch1m)}
          valueTone={oddsTone(touch1m)}
          sub={sigma === null ? "measuring for a minute…" : feed.mids.length < 300 ? "odds, at the pace since you opened this" : "odds, at the last 5 min's pace"}
        />
        <Stat
          label="Book tilt within 10 bp"
          value={depth10?.imbalance !== null && depth10?.imbalance !== undefined ? `${depth10.imbalance > 0 ? "+" : ""}${(depth10.imbalance * 100).toFixed(0)}%` : "—"}
          valueTone={tone(depth10?.imbalance)}
          sub={depth10 ? `bids ${fmtUsd(depth10.bidUsd)}, asks ${fmtUsd(depth10.askUsd)}` : undefined}
        />
        <Stat label="Taker flow, 1 min" value={fmtUsd(feed.flows.m1.deltaUsd, true)} valueTone={tone(feed.flows.m1.deltaUsd)} sub={`5 min ${fmtUsd(feed.flows.m5.deltaUsd, true)}`} />
        <Stat
          label={info.hl ? `Hyperliquid ${info.hl} funding` : "Perp funding"}
          value={perp ? `${(perp.fundingHourly * 100).toFixed(4)}%/h` : "—"}
          valueTone={perp ? tone(perp.fundingHourly) : ""}
          sub={perp ? `${(perp.fundingHourly * 24 * 365 * 100).toFixed(1)}% a year, OI ${fmtUsd(perp.openInterestUsd)}` : info.hl ? "loading…" : "no perp to compare"}
        />
      </dl>

      <div className="mt-3 grid gap-3 lg:grid-cols-12">
        <Panel
          title="Order book, all three venues"
          aside={
            <span className="flex flex-wrap gap-x-2">
              {VENUES.filter((v) => VENUE_SYMBOLS[key][v]).map((v) => (
                <span key={v} className="whitespace-nowrap">
                  <span className={`inline-block h-2 w-2 rounded-sm align-middle ${VENUE_BG[v]}`} aria-hidden="true" /> {VENUE_LABEL[v]}
                </span>
              ))}
              <span className="num whitespace-nowrap">step {fmtNum(step, info.dp)}</span>
            </span>
          }
          className="lg:col-span-5"
          testId="depth-book"
        >
          {rows.length ? <Ladder rows={rows} dp={info.dp} median={mid} marks={marks} /> : <p className="px-3 py-10 text-center text-sm text-faint">Connecting to the exchanges…</p>}
          {offLadder.length ? (
            <p className="border-t border-line px-3 py-2 text-xs text-muted">
              Beyond this ladder:{" "}
              {offLadder.map((m, i) => (
                <span key={`${m.label}-${m.price}-${i}`} className="num">
                  {i ? ", " : ""}
                  <span className={MARK_TEXT[m.tone]}>{m.label}</span> {fmtNum(m.price, info.dp)}
                  {mid !== null ? ` (${fmtBp(Math.abs(((m.price - mid) / mid) * 1e4), 0)} away)` : ""}
                </span>
              ))}
            </p>
          ) : null}
        </Panel>

        <div className="grid min-w-0 content-start gap-3 lg:col-span-4">
          <Panel title="Venues" aside="vs the median" testId="depth-venues">
            {/* Under 640 px each row is a two-line card (row-cards): the venue and how far it is off the median, then its quote. */}
            <div className="overflow-x-auto">
              <table className="data-table row-cards num text-[0.75rem]">
                <thead>
                  <tr>
                    <th>Venue</th>
                    <th className="r">Bid</th>
                    <th className="r">Ask</th>
                    <th className="r">Spread</th>
                    <th className="r">Off median</th>
                  </tr>
                </thead>
                <tbody>
                  {quotes.map(({ venue, q, st }) => {
                    const off = q && mid ? ((q.mid - mid) / mid) * 1e4 : null;
                    const stale = !st?.connected || (st.lastMs > 0 && Date.now() - st.lastMs > 10_000);
                    return (
                      <tr key={venue} data-testid={`depth-venue-${venue}`}>
                        <td data-cell="title">
                          <span className={`inline-block h-2 w-2 rounded-full align-middle ${stale ? "bg-faint" : VENUE_BG[venue]}`} aria-hidden="true" />{" "}
                          <span className={stale ? "text-faint" : ""}>{VENUE_LABEL[venue]}</span>
                          {stale ? <span className="ml-1 text-2xs text-warn">{st?.connected ? "quiet" : "connecting"}</span> : null}
                        </td>
                        <td className="r text-long" data-label="Bid">
                          {fmtNum(q?.bid, info.dp)}
                        </td>
                        <td className="r text-short" data-label="Ask">
                          {fmtNum(q?.ask, info.dp)}
                        </td>
                        <td className="r" data-label="Spread">
                          {fmtBp(q?.spreadBp, 2)}
                        </td>
                        <td className={`r ${off !== null && Math.abs(off) >= 1 ? (off > 0 ? "text-long" : "text-short") : "text-muted"}`} data-cell="lead" data-label="Off median">
                          {fmtBp(off, 2, true)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <p className="border-t border-line px-3 py-2 text-xs text-faint">
              The oracle signs the median of the venues that agree. One venue far off the others is the one leading, or the one that is wrong.
            </p>
          </Panel>

          <Panel title="The median, last 15 minutes" aside={held.length ? "with your levels" : `${isLong ? "long" : "short"} at ${leverage}x`}>
            <MedianSpark mids={feed.mids} marks={marks} dp={info.dp} />
          </Panel>

          <Panel title={`Our markets on ${info.label}`} aside="on chain" testId="depth-ours">
            {/* Under 640 px: the market and its leverage now, then open interest and funding (row-cards). */}
            <div className="overflow-x-auto">
              <table className="data-table row-cards num text-[0.75rem]">
                <thead>
                  <tr>
                    <th>Market</th>
                    <th className="r">Max now</th>
                    <th className="r">Longs</th>
                    <th className="r">Shorts</th>
                    <th className="r">Funding</th>
                  </tr>
                </thead>
                <tbody>
                  {ours.map((m) => {
                    const long = Number(m.longOi) / 1e6;
                    const short = Number(m.shortOi) / 1e6;
                    const guard = keeperDetail?.guard?.markets?.[m.symbol];
                    const fundingHourlyPct = (Number(m.fundingRate) / 1e18) * 3600 * 100;
                    return (
                      <tr key={m.id} data-testid={`depth-ours-${m.symbol}`}>
                        <td data-cell="title">
                          {m.symbol}
                          {guard?.tripped ? (
                            <span
                              className="tag ml-1"
                              data-tone="warn"
                              title={`Prices are moving fast on the exchanges, so new positions here are capped at ${m.maxLeverageNow}x until they calm down. Open positions are not touched.`}
                            >
                              capped while volatile
                            </span>
                          ) : null}
                        </td>
                        <td className={`r ${m.maxLeverageNow < m.maxLeverage ? "text-warn" : ""}`} data-cell="lead" data-label="Max now">
                          {m.maxLeverageNow}x
                        </td>
                        <td className="r" data-label="Longs">
                          {fmtUsd(long)}
                        </td>
                        <td className="r" data-label="Shorts">
                          {fmtUsd(short)}
                        </td>
                        <td className={`r ${tone(-fundingHourlyPct)}`} data-label="Funding">
                          {fundingHourlyPct.toFixed(4)}%/h
                        </td>
                      </tr>
                    );
                  })}
                  {ours.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="text-faint" data-cell="title">
                        Loading markets…
                      </td>
                    </tr>
                  ) : null}
                </tbody>
              </table>
            </div>
            <dl className="num grid grid-cols-2 gap-2 border-t border-line px-3 py-2 text-xs sm:grid-cols-4 lg:grid-cols-2 2xl:grid-cols-4">
              <div>
                <dt className="text-faint">New orders seen after, median / slowest 5%</dt>
                <dd>{seen?.n ? `${((seen.p50Ms ?? 0) / 1000).toFixed(0)} / ${((seen.p95Ms ?? 0) / 1000).toFixed(0)} s` : "no new orders this hour"}</dd>
              </div>
              <div>
                <dt className="text-faint">Then filled in, median / slowest 5%</dt>
                <dd>{fill?.n ? `${fill.p50Ms ?? "—"} / ${fill.p95Ms ?? "—"} ms` : "no fills this hour"}</dd>
              </div>
              <div>
                <dt className="text-faint">Price noise across venues</dt>
                <dd>{noise ? fmtBp(Math.max(noise.etaAcBp ?? 0, noise.etaSigBp ?? 0), 2) : "—"}</dd>
              </div>
              <div>
                <dt className="text-faint">Typical 1 s move</dt>
                <dd>{noise?.sd1sBp !== undefined ? fmtBp(noise.sd1sBp, 2) : "—"}</dd>
              </div>
            </dl>
          </Panel>
        </div>

        <Panel title="Tape" aside="takers, all venues" className="lg:col-span-3">
          <div className="grid gap-3 border-b border-line px-3 py-2.5" data-testid="depth-flow">
            <FlowBar label="Last minute" flow={feed.flows.m1} />
            <FlowBar label="5 minutes" flow={feed.flows.m5} />
            <FlowBar label={feed.tapeSeconds < 900 ? `Since you opened this (${Math.ceil(feed.tapeSeconds / 60)} min)` : "15 minutes"} flow={feed.flows.m15} />
          </div>
          <Tape feed={feed} dp={info.dp} bigPrintUsd={info.bigPrintUsd} />
        </Panel>
      </div>

      <Panel title="Perpetuals elsewhere" aside="Hyperliquid, every 15 s" className="mt-3" testId="depth-perps">
        <div className="overflow-x-auto">
          <table className="data-table num text-[0.75rem]">
            <thead>
              <tr>
                <th>Perp</th>
                <th className="r">Mark</th>
                <th className="r">Premium to its oracle</th>
                <th className="r">Funding / h</th>
                <th className="r">Funding a year</th>
                <th className="r">Open interest</th>
                <th className="r">24 h volume</th>
                <th className="r">Max leverage</th>
              </tr>
            </thead>
            <tbody>
              {(["BTC", "ETH", "SOL", "PAXG"] as const).map((n) => {
                const p = hl.data?.get(n);
                const selected = info.hl === n;
                return (
                  <tr key={n} className={selected ? "bg-raised" : ""}>
                    <td className={selected ? "font-semibold" : ""}>{n}</td>
                    <td className="r">{fmtNum(p?.markPx, n === "SOL" ? 3 : 2)}</td>
                    <td className={`r ${tone(p?.premiumBp)}`}>{fmtBp(p?.premiumBp, 1, true)}</td>
                    <td className={`r ${tone(p?.fundingHourly)}`}>{p ? `${(p.fundingHourly * 100).toFixed(4)}%` : "—"}</td>
                    <td className="r">{p ? `${(p.fundingHourly * 24 * 365 * 100).toFixed(1)}%` : "—"}</td>
                    <td className="r">{fmtUsd(p?.openInterestUsd)}</td>
                    <td className="r">{fmtUsd(p?.dayVolumeUsd)}</td>
                    <td className="r">{p?.maxLeverage ? `${p.maxLeverage}x` : "—"}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {hl.isError ? <p className="border-t border-line px-3 py-2 text-xs text-warn">Hyperliquid did not answer; retrying.</p> : null}
        <p className="border-t border-line px-3 py-2 text-xs text-faint">
          Positive funding means longs pay shorts: crowded longs elsewhere. A rich premium with heavy taker buying on the tape is the setup squeezes start from.
        </p>
      </Panel>
    </main>
  );
}
