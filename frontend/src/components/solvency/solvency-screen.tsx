"use client";

import { useMemo, useState, type ReactNode } from "react";
import { useAppConfig } from "@/components/providers";
import { SourceAddresses, Src, castCommands, contractName, explorerLink } from "@/components/solvency/sources";
import { Tip } from "@/components/tip";
import { useMarketData, useNow } from "@/hooks/use-market-data";
import { SOLVENCY_REFRESH_MS, useKeeperFiles, useSolvency, type SolvencyRead } from "@/hooks/use-solvency";
import { useAccountView } from "@/hooks/use-wallet";
import { feedMeta } from "@/lib/feeds";
import { autoDecimals, fmtAge, fmtPrice, fmtUsdc, fmtUtc, priceToNum, shortAddress } from "@/lib/format";
import { fmtBpsShare, fmtCoverage, positionWorstCase, type MarketSolvency, type SolvencyReport, type Verdict } from "@/lib/solvency";

const REPO = "https://github.com/0xAndersen/dry-powder/blob/main";

const VERDICT: Record<Verdict, { title: string; tone: string }> = {
  idle: { title: "Yes. No position is open, so nothing can be owed.", tone: "text-long" },
  covered: { title: "Yes. The vault can pay every winner.", tone: "text-long" },
  "covered-net": { title: "Yes, once the losing side pays in.", tone: "text-warn" },
  short: { title: "Not in the worst case.", tone: "text-short" },
};

/** "08:40:12 UTC", with the date in front when it is not the day of `reference` (both unix seconds). */
function utcTime(t: number, reference: number): string {
  const iso = new Date(t * 1000).toISOString();
  const sameDay = iso.slice(0, 10) === new Date(reference * 1000).toISOString().slice(0, 10);
  return sameDay ? `${iso.slice(11, 19)} UTC` : fmtUtc(t);
}

/** Share of the larger of two amounts, for bar widths. */
const width = (value: bigint, top: bigint) => (top > 0n ? `${Number((value * 10_000n) / top) / 100}%` : "0%");
const pnlTone = (v: bigint | null) => (v === null || v === 0n ? "" : v > 0n ? "text-short" : "text-long");

function Section({ id, title, intro, children }: { id: string; title: string; intro?: ReactNode; children: ReactNode }) {
  return (
    <section className="panel" aria-labelledby={`${id}-title`} id={id}>
      <div className="border-b border-line px-4 py-3">
        <h2 id={`${id}-title`} className="panel-title text-sm">
          {title}
        </h2>
        {intro ? <p className="mt-1 max-w-[80ch] text-[0.8125rem] text-muted">{intro}</p> : null}
      </div>
      {children}
    </section>
  );
}

/** A labelled figure with its source underneath. */
function Fig({ label, value, src, tone = "", testId, raw, note }: { label: ReactNode; value: ReactNode; src?: ReactNode; tone?: string; testId?: string; raw?: bigint; note?: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted">{label}</dt>
      <dd className={`num mt-0.5 text-base ${tone}`} data-testid={testId} data-value={raw === undefined ? undefined : String(raw)}>
        {value}
      </dd>
      {note ? <dd className="text-2xs text-faint">{note}</dd> : null}
      {src ? <dd className="mt-0.5">{src}</dd> : null}
    </div>
  );
}

/** "matches" when a total the contract keeps equals the sum of its parts, otherwise the difference. */
function Check({ a, b, sym, more = "more than", less = "less than" }: { a: bigint; b: bigint; sym: string; more?: string; less?: string }) {
  if (a === b) return <span className="tag border-long/50 text-long">matches</span>;
  const d = a > b ? a - b : b - a;
  return (
    <span className="tag" data-tone={a > b ? undefined : "warn"}>
      {fmtUsdc(d, 6)} {sym} {a > b ? more : less}
    </span>
  );
}

export function SolvencyScreen() {
  const cfg = useAppConfig();
  const view = useAccountView();
  const query = useSolvency(view.address ?? null);
  const read = query.data;

  return (
    <SourceAddresses addresses={read?.input.addresses ?? null}>
      <div className="flex flex-col gap-2" data-testid="solvency-screen">
        <div className="px-1 pb-1 pt-3 sm:pt-4">
          <h1 className="wide text-2xl font-semibold leading-tight sm:text-[2rem]">Can the vault pay every winner?</h1>
          <p className="mt-2 max-w-[78ch] text-muted">
            The house vault is the other side of every trade, so every winner is paid from it. This page reads the vault, the engine and the oracle at one block, every{" "}
            {SOLVENCY_REFRESH_MS / 1000} seconds, and works out the most the vault could owe. Each figure names the contract and view it comes from: open it in the
            explorer, or repeat the call at the same block (commands at the end).
          </p>
          <ReadStatus read={read} updatedAt={query.dataUpdatedAt} />
        </div>

        {query.isError ? (
          <div className="notice flex flex-wrap items-center gap-3" data-tone="error" role="alert">
            <span className="flex-1">
              {read ? "The latest read failed; the figures below are from the last block that could be read." : "The chain could not be read."} The RPC may be down, or the configured
              contract addresses may not match this network. Retrying every {SOLVENCY_REFRESH_MS / 1000} seconds.
            </span>
            <button type="button" className="btn btn-sm" onClick={() => void query.refetch()}>
              Retry now
            </button>
          </div>
        ) : null}

        {read ? (
          <>
            <Headline r={read.report} />
            {/* While another account's read is in flight the last one is still on screen: leave its positions out. */}
            {view.address && read.positions && !query.isPlaceholderData ? (
              <Positions read={read} account={view.address} own={!view.watching} />
            ) : null}
            <WorstCase r={read.report} />
            <CurrentPrices r={read.report} />
            <Exposure r={read.report} />
            <Reserved r={read.report} />
            <Liveness r={read.report} />
            <CheckIt read={read} account={view.address ?? null} />
          </>
        ) : query.isError ? null : (
          <section className="panel flex h-48 items-center justify-center gap-2 text-muted" role="status">
            <span className="spinner" aria-hidden="true" /> Reading the vault, the engine and the oracle at the latest block
          </section>
        )}
        <p className="px-1 text-2xs text-faint">
          How each figure is worked out: <a className="link" href={`${REPO}/docs/solvency.md`} target="_blank" rel="noreferrer">docs/solvency.md</a>. The contracts:{" "}
          <a className="link" href={`${REPO}/contracts/src/HouseVault.sol`} target="_blank" rel="noreferrer">HouseVault</a>,{" "}
          <a className="link" href={`${REPO}/contracts/src/PerpEngineBase.sol`} target="_blank" rel="noreferrer">PerpEngineBase</a>,{" "}
          <a className="link" href={`${REPO}/contracts/src/PerpEngineExt.sol`} target="_blank" rel="noreferrer">PerpEngineExt</a> and{" "}
          <a className="link" href={`${REPO}/contracts/src/EngineLens.sol`} target="_blank" rel="noreferrer">EngineLens</a>. {cfg.collateralIsTest ? `On testnet the collateral, ${cfg.collateralSymbol}, has no value.` : ""}
        </p>
      </div>
    </SourceAddresses>
  );
}

function ReadStatus({ read, updatedAt }: { read: SolvencyRead | undefined; updatedAt: number }) {
  const now = useNow(1_000);
  if (!read) return null;
  const ago = Math.max(0, Math.round((now - updatedAt) / 1000));
  const stale = now - updatedAt > SOLVENCY_REFRESH_MS * 3;
  return (
    <p className="mt-2 text-xs text-faint" data-testid="solvency-block" data-block={read.report.block}>
      <span className="status-dot mr-2 align-middle" data-tone={stale ? "warn" : "ok"} aria-hidden="true" />
      <span className="num">
        Read at block {read.report.block.toLocaleString("en-US")}, {utcTime(read.report.blockTime, read.report.blockTime)}, {ago} s ago
      </span>
    </p>
  );
}

// ─────────────────────────────── The answer ───────────────────────────────

function Headline({ r }: { r: SolvencyReport }) {
  const sym = useAppConfig().collateralSymbol;
  const v = VERDICT[r.verdict];
  const multiple = r.maxProfitMultiple.toString();
  const top = [r.assets, r.worstNoOffsets, r.worstNet].reduce((a, b) => (b > a ? b : a), 0n);
  const bar = (value: bigint, color: string) => (
    <span className="mt-1 block h-2 overflow-hidden rounded-[var(--radius-sm-ui)] bg-line" aria-hidden="true">
      <span className="block h-full" style={{ width: width(value, top), background: color }} />
    </span>
  );
  const ratioTone = (bps: bigint | null) => (bps === null ? "" : bps >= 10_000n ? "text-long" : "text-short");

  let explain: ReactNode;
  if (r.verdict === "idle") explain = <>No position is open. The vault holds {fmtUsdc(r.assets)} {sym}.</>;
  else if (r.verdict === "covered")
    explain = (
      <>
        If every open position won the most it can ({multiple}x its margin) at the same time, traders would be owed {fmtUsdc(r.worstNoOffsets)} {sym}. The vault holds{" "}
        {fmtUsdc(r.assets)}.
      </>
    );
  else if (r.verdict === "covered-net")
    explain = (
      <>
        Every open position at its maximum at once would need {fmtUsdc(r.worstNoOffsets)} {sym}, {fmtUsdc(r.gapNoOffsets)} more than the vault holds. That needs the longs
        and the shorts of a market to win together. At any one price per market, after the losing side&rsquo;s margin comes in, the most owed is {fmtUsdc(r.worstNet)}: covered.
      </>
    );
  else
    explain = (
      <>
        If every market moved the worst way for the vault, traders could be owed {fmtUsdc(r.worstNet)} {sym} after the losing side pays in: {fmtUsdc(r.gapNet)} more than the
        vault holds. A payout never blocks a close: the vault pays what it has and records the rest (HouseVault.totalShortfall).
      </>
    );

  return (
    <section
      className="panel grid grid-cols-1 gap-5 p-4 sm:p-5 lg:grid-cols-[1.1fr_1fr] lg:gap-8"
      aria-label="The answer"
      data-testid="solvency-headline"
      data-verdict={r.verdict}
      data-block={r.block}
      data-coverage-bps={r.coverageBps === null ? "" : String(r.coverageBps)}
      data-net-coverage-bps={r.netCoverageBps === null ? "" : String(r.netCoverageBps)}
    >
      <div className="min-w-0">
        <p className={`wide text-xl leading-snug sm:text-2xl ${v.tone}`}>{v.title}</p>
        <dl className="mt-4 flex flex-wrap gap-x-8 gap-y-3">
          <div>
            <dt className="text-xs text-muted">Every position at its cap</dt>
            <dd className={`num text-[2.25rem] font-semibold leading-none ${ratioTone(r.coverageBps)}`} data-testid="solvency-coverage">
              {r.coverageBps === null ? "—" : fmtCoverage(r.coverageBps)}
            </dd>
            <dd className="mt-1 text-2xs text-faint">covered, no losses counted</dd>
          </div>
          <div>
            <dt className="text-xs text-muted">At one price per market</dt>
            <dd className={`num text-[2.25rem] font-semibold leading-none ${ratioTone(r.netCoverageBps)}`} data-testid="solvency-net-coverage">
              {r.netCoverageBps === null ? "—" : fmtCoverage(r.netCoverageBps)}
            </dd>
            <dd className="mt-1 text-2xs text-faint">covered, net of the other side</dd>
          </div>
        </dl>
        <p className="mt-4 max-w-[62ch] text-[0.8125rem] text-muted">{explain}</p>
        {r.reserved.shortfall > 0n ? (
          <p className="notice mt-3" data-tone="warn">
            Since launch the vault has been unable to pay {fmtUsdc(r.reserved.shortfall)} {sym} of trader profit in full. <Src s="shortfall" />
          </p>
        ) : null}
      </div>

      <dl className="grid min-w-0 grid-cols-1 content-start gap-4">
        <div>
          <div className="flex items-baseline justify-between gap-3">
            <dt className="text-[0.8125rem] text-text">Vault assets</dt>
            <dd className="num text-[0.9375rem]" data-testid="solvency-assets" data-value={String(r.assets)}>
              {fmtUsdc(r.assets)} <span className="text-faint">{sym}</span>
            </dd>
          </div>
          {bar(r.assets, "var(--color-accent)")}
          <dd className="mt-1 flex flex-wrap justify-between gap-x-3 text-2xs text-faint">
            <span>The realised balance: a winner is paid out of it</span>
            <Src s="assets" />
          </dd>
        </div>
        <div>
          <div className="flex items-baseline justify-between gap-3">
            <dt className="text-[0.8125rem] text-text">Worst case, every position at its cap</dt>
            <dd className="num text-[0.9375rem]" data-testid="solvency-worst" data-value={String(r.worstNoOffsets)}>
              {fmtUsdc(r.worstNoOffsets)} <span className="text-faint">{sym}</span>
            </dd>
          </div>
          {bar(r.worstNoOffsets, "var(--color-short)")}
          <dd className="mt-1 flex flex-wrap justify-between gap-x-3 text-2xs text-faint">
            <span>
              {multiple}x the long and short margin of every market
            </span>
            <span className="flex flex-wrap gap-x-2">
              <Src s="multiple" />
              <Src s="markets" />
            </span>
          </dd>
        </div>
        <div>
          <div className="flex items-baseline justify-between gap-3">
            <dt className="text-[0.8125rem] text-text">Worst case at one price per market, net</dt>
            <dd className="num text-[0.9375rem]" data-testid="solvency-worst-net" data-value={String(r.worstNet)}>
              {fmtUsdc(r.worstNet)} <span className="text-faint">{sym}</span>
            </dd>
          </div>
          {bar(r.worstNet, "var(--color-warn)")}
          <dd className="mt-1 text-2xs text-faint">One side of each market at its cap, the other side marked at that price (below)</dd>
        </div>
      </dl>
    </section>
  );
}

// ─────────────────────────────── One account ───────────────────────────────

function Positions({ read, account, own }: { read: SolvencyRead; account: string; own: boolean }) {
  const sym = useAppConfig().collateralSymbol;
  const { byId } = useMarketData();
  const r = read.report;
  const markets = new Map(r.markets.map((m) => [m.id, m]));
  const positions = read.positions ?? [];
  return (
    <Section
      id="positions"
      title={own ? "Your positions" : `Positions of ${shortAddress(account)}`}
      intro={
        <>
          A position can win at most {r.maxProfitMultiple.toString()}x its margin. That amount is part of its market&rsquo;s worst case below, which the vault covers{" "}
          {fmtCoverage(r.coverageBps)} with every position at its cap. <Src s="positions" />
        </>
      }
    >
      {positions.length === 0 ? (
        <p className="px-4 py-4 text-[0.8125rem] text-muted">No open positions at this block.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="data-table">
            <thead>
              <tr>
                <th>Market</th>
                <th>Side</th>
                <th className="r">Margin</th>
                <th className="r">Size</th>
                <th className="r">Most it can win</th>
                <th className="r">Reached at</th>
                <th className="r">Share of its side&rsquo;s worst case</th>
              </tr>
            </thead>
            <tbody>
              {positions.map((p) => {
                const m = markets.get(p.priceId);
                const symbol = m?.symbol ?? byId.get(p.priceId)?.symbol ?? shortAddress(p.priceId);
                const worst = positionWorstCase(p, r.maxProfitMultiple);
                const side = m ? (p.isLong ? m.longCap : m.shortCap) : 0n;
                const dp = byId.get(p.priceId)?.priceDecimals ?? autoDecimals(priceToNum(p.entryPrice));
                return (
                  <tr key={p.key} data-testid={`solvency-position-${symbol}`} data-cap={String(worst.cap)} data-margin={String(p.margin)}>
                    <td className="wide">{symbol}</td>
                    <td className={p.isLong ? "text-long" : "text-short"}>{p.isLong ? "Long" : "Short"}</td>
                    <td className="r num">{fmtUsdc(p.margin)}</td>
                    <td className="r num">{fmtUsdc(p.size)}</td>
                    <td className="r num">
                      {fmtUsdc(worst.cap)} <span className="text-faint">{sym}</span>
                    </td>
                    <td className="r num">{worst.capPrice === null ? <span className="text-faint">not reachable</span> : fmtPrice(worst.capPrice, dp)}</td>
                    <td className="r num">{side > 0n ? fmtBpsShare((worst.cap * 10_000n) / side) : "—"}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </Section>
  );
}

// ─────────────────────────────── Worst case ───────────────────────────────

function useDecimals() {
  const { byId } = useMarketData();
  return (m: MarketSolvency, price: bigint) => byId.get(m.id)?.priceDecimals ?? autoDecimals(priceToNum(price));
}

function OpenOnly({ r, children }: { r: SolvencyReport; children: (open: MarketSolvency[]) => ReactNode }) {
  const open = r.markets.filter((m) => m.longOi > 0n || m.shortOi > 0n || m.longMargin > 0n || m.shortMargin > 0n);
  const idle = r.markets.length - open.length;
  return (
    <>
      {open.length === 0 ? <p className="px-4 py-4 text-[0.8125rem] text-muted">No market has open positions at this block.</p> : children(open)}
      {idle > 0 && open.length > 0 ? (
        <p className="border-t border-line px-4 py-2 text-2xs text-faint">
          {idle} other {idle === 1 ? "market has" : "markets have"} no open positions.
        </p>
      ) : null}
    </>
  );
}

function scenario(m: MarketSolvency, dp: (m: MarketSolvency, p: bigint) => number): string {
  if (m.worstSide === null) return "—";
  const who = m.worstSide === "long" ? "Longs" : "Shorts";
  if (m.worstPrice === null) return `${who} at their cap`;
  if (m.worstPrice === 0n) return `${who} win all they can: the price falls to zero`;
  return `${who} at their cap at ${fmtPrice(m.worstPrice, dp(m, m.worstPrice))}`;
}

function WorstCase({ r }: { r: SolvencyReport }) {
  const sym = useAppConfig().collateralSymbol;
  const dp = useDecimals();
  const multiple = r.maxProfitMultiple.toString();
  return (
    <Section
      id="worst-case"
      title="Worst case, per market"
      intro={
        <>
          No position can win more than {multiple}x its margin, so the longs of a market can win at most {multiple}x their margin together, and the same for the shorts.{" "}
          <em className="not-italic text-text">No offsets</em> adds both sides: every position at its cap, no loser paying in. <em className="not-italic text-text">At one price</em>{" "}
          takes the price where one side reaches its cap and marks the other side there from its units (it loses at most its margin); the worse of the two prices counts.
        </>
      }
    >
      <OpenOnly r={r}>
        {(open) => (
          <div className="overflow-x-auto">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Market</th>
                  <th className="r">Long margin</th>
                  <th className="r">Longs can win</th>
                  <th className="r">Short margin</th>
                  <th className="r">Shorts can win</th>
                  <th className="r">No offsets</th>
                  <th className="r">At one price</th>
                  <th>Where</th>
                </tr>
              </thead>
              <tbody>
                {open.map((m) => (
                  <tr
                    key={m.id}
                    data-testid={`solvency-market-${m.symbol}`}
                    data-long-margin={String(m.longMargin)}
                    data-short-margin={String(m.shortMargin)}
                    data-long-cap={String(m.longCap)}
                    data-short-cap={String(m.shortCap)}
                    data-worst-net={String(m.worstNet)}
                  >
                    <td className="wide">
                      {m.symbol}
                      {m.settled ? <span className="tag ml-2">Settled</span> : null}
                    </td>
                    <td className="r num text-muted">{fmtUsdc(m.longMargin)}</td>
                    <td className="r num">{fmtUsdc(m.longCap)}</td>
                    <td className="r num text-muted">{fmtUsdc(m.shortMargin)}</td>
                    <td className="r num">{fmtUsdc(m.shortCap)}</td>
                    <td className="r num">{fmtUsdc(m.worstNoOffsets)}</td>
                    <td className="r num">{fmtUsdc(m.worstNet)}</td>
                    <td className="text-xs text-muted">{scenario(m, dp)}</td>
                  </tr>
                ))}
                <tr className="font-semibold">
                  <td>All markets</td>
                  <td className="r num">{fmtUsdc(open.reduce((s, m) => s + m.longMargin, 0n))}</td>
                  <td className="r num">{fmtUsdc(open.reduce((s, m) => s + m.longCap, 0n))}</td>
                  <td className="r num">{fmtUsdc(open.reduce((s, m) => s + m.shortMargin, 0n))}</td>
                  <td className="r num">{fmtUsdc(open.reduce((s, m) => s + m.shortCap, 0n))}</td>
                  <td className="r num">
                    {fmtUsdc(r.worstNoOffsets)} <span className="font-normal text-faint">{sym}</span>
                  </td>
                  <td className="r num">
                    {fmtUsdc(r.worstNet)} <span className="font-normal text-faint">{sym}</span>
                  </td>
                  <td className="text-xs font-normal text-faint">each market at its own worst price</td>
                </tr>
              </tbody>
            </table>
          </div>
        )}
      </OpenOnly>
      <p className="flex flex-wrap gap-x-3 gap-y-1 border-t border-line px-4 py-2">
        <Src s="markets" prefix="Margins and units:" />
        <Src s="multiple" prefix="Cap:" />
        <span className="text-2xs text-faint">
          Within a side positions are netted and funding is left out, as in the engine&rsquo;s own mark. Turbo markets keep a share of each win, which is not subtracted here.
        </span>
      </p>
    </Section>
  );
}

// ─────────────────────────────── Current prices ───────────────────────────────

function CurrentPrices({ r }: { r: SolvencyReport }) {
  const sym = useAppConfig().collateralSymbol;
  const dp = useDecimals();
  const c = r.current;
  const owes = c.engineTraderPnl;
  return (
    <Section
      id="current"
      title="At current prices"
      intro={
        <>
          The engine marks each side of a market from its units (size over entry price, summed): the longs are worth units times the price, the shorts owe it. Each side is held
          between losing its margin and winning its cap. Positive means traders are up, which the vault owes.
        </>
      }
    >
      <dl className="grid grid-cols-2 gap-x-4 gap-y-4 px-4 py-4 sm:grid-cols-3 lg:grid-cols-5">
        <Fig label="Realised balance" value={fmtUsdc(c.realised)} src={<Src s="assets" />} />
        <Fig
          label="Open trades"
          value={owes === 0n ? "flat" : `traders ${owes > 0n ? "up" : "down"} ${fmtUsdc(owes < 0n ? -owes : owes)}`}
          tone={pnlTone(owes)}
          src={<Src s="traderPnl" />}
        />
        <Fig label="Marked value" value={fmtUsdc(c.marked)} note="Realised balance less what traders are up (plus what they are down)" src={<Src s="marked" />} />
        <Fig label="NAV" value={fmtUsdc(c.nav)} note="The lower of the two: withdrawals are priced here" src={<Src s="nav" />} testId="solvency-nav" raw={c.nav} />
        <Fig label="Entry value" value={fmtUsdc(c.entry)} note="The higher of the two: deposits buy in here" src={<Src s="entry" />} />
      </dl>
      <OpenOnly r={r}>
        {(open) => (
          <div className="overflow-x-auto border-t border-line">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Market</th>
                  <th className="r">Price</th>
                  <th className="r">Longs</th>
                  <th className="r">Shorts</th>
                  <th className="r">Traders, net</th>
                </tr>
              </thead>
              <tbody>
                {open.map((m) => (
                  <tr key={m.id}>
                    <td className="wide">{m.symbol}</td>
                    <td className="r num">{m.markPrice === null ? <span className="text-faint">no price</span> : fmtPrice(m.markPrice, dp(m, m.markPrice))}</td>
                    <td className={`r num ${pnlTone(m.longPnl)}`}>{m.longPnl === null ? "—" : fmtUsdc(m.longPnl, 2, { sign: true })}</td>
                    <td className={`r num ${pnlTone(m.shortPnl)}`}>{m.shortPnl === null ? "—" : fmtUsdc(m.shortPnl, 2, { sign: true })}</td>
                    <td className={`r num ${pnlTone(m.pnl)}`}>{m.pnl === null ? "—" : fmtUsdc(m.pnl, 2, { sign: true })}</td>
                  </tr>
                ))}
                <tr className="font-semibold">
                  <td>All markets</td>
                  <td />
                  <td />
                  <td className="r text-xs font-normal text-faint">
                    {c.traderPnl === c.engineTraderPnl ? (
                      <span className="tag border-long/50 text-long">matches the engine</span>
                    ) : (
                      <span title="The engine leaves out a market whose price is too uncertain; the lens still reports its last price">engine: {fmtUsdc(c.engineTraderPnl, 2, { sign: true })}</span>
                    )}
                  </td>
                  <td className={`r num ${pnlTone(c.traderPnl)}`}>
                    {fmtUsdc(c.traderPnl, 2, { sign: true })} <span className="font-normal text-faint">{sym}</span>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        )}
      </OpenOnly>
      <p className="flex flex-wrap gap-x-3 gap-y-1 border-t border-line px-4 py-2">
        <Src s="markets" prefix="Units, margins and prices:" />
        <Src s="traderPnl" prefix="Engine total:" />
        <span className="text-2xs text-faint">
          Winning sides alone are up {fmtUsdc(c.owedToWinners)} {sym}.{c.unpriced > 0 ? ` ${c.unpriced} market${c.unpriced === 1 ? " has" : "s have"} no price and ${c.unpriced === 1 ? "is" : "are"} left out, as the engine leaves them out.` : ""}
        </span>
      </p>
    </Section>
  );
}

// ─────────────────────────────── Exposure ───────────────────────────────

function Exposure({ r }: { r: SolvencyReport }) {
  const sym = useAppConfig().collateralSymbol;
  const e = r.exposure;
  const times = `${Number(e.maxOiToNavBps) / 10_000}x`;
  const used = e.capUsedBps ?? 0n;
  return (
    <Section
      id="exposure"
      title="Exposure"
      intro={
        <>
          Exposure is what a side can cost the vault at most: its open interest, or its margin times the cap where that is less. All markets together may hold exposure up to{" "}
          {times} the vault&rsquo;s NAV; an open that would pass it is refused. The withdrawal reserve keeps back the net exposure (the difference between the sides) divided by{" "}
          {times.replace("x", "")}.
        </>
      }
    >
      <div className="px-4 py-4">
        <div className="flex flex-wrap items-baseline justify-between gap-2 text-[0.8125rem]">
          <span className="text-muted">Vault cap used</span>
          <span className={`num ${used >= 9_000n ? "text-warn" : "text-text"}`}>
            {fmtUsdc(e.totalExposure)} of {fmtUsdc(e.cap)} {sym} ({fmtBpsShare(e.capUsedBps)})
          </span>
        </div>
        <span className="oi-bar mt-1.5 block" aria-hidden="true">
          <span style={{ width: `${Math.min(100, Number(used) / 100)}%`, background: used >= 9_000n ? "var(--color-warn)" : "var(--color-accent)" }} />
        </span>
        <p className="mt-1 flex flex-wrap items-baseline gap-x-1.5 gap-y-1 text-2xs text-faint">
          <Src s="totalExposure" />
          <span>of a cap of</span>
          <Src s="nav" />
          <span>x</span>
          <Src s="maxOiToNavBps" />
          <span>/ 10,000</span>
        </p>
      </div>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-4 border-t border-line px-4 py-4 sm:grid-cols-3 lg:grid-cols-5">
        <Fig label="Open interest" value={fmtUsdc(e.totalOpenInterest)} testId="solvency-total-oi" raw={e.totalOpenInterest} src={<Src s="totalOpenInterest" />} note={e.openInterestSum === e.totalOpenInterest ? "equals the markets' sum" : `markets add up to ${fmtUsdc(e.openInterestSum)}`} />
        <Fig label="Exposure" value={fmtUsdc(e.totalExposure)} testId="solvency-total-exposure" raw={e.totalExposure} src={<Src s="totalExposure" />} note={e.exposureSum === e.totalExposure ? "equals the markets' sum" : `markets add up to ${fmtUsdc(e.exposureSum)}`} />
        <Fig label="Net exposure" value={fmtUsdc(e.net)} note="Long less short exposure, per market" />
        <Fig label="Withdrawal reserve" value={fmtUsdc(e.reservedLiquidity)} src={<Src s="reservedLiquidity" />} note={e.reservedComputed === e.reservedLiquidity ? `net exposure / ${times.replace("x", "")}` : `net exposure gives ${fmtUsdc(e.reservedComputed)}`} />
        <Fig label="Room for new exposure" value={fmtUsdc(e.room)} />
      </dl>
      <OpenOnly r={r}>
        {(open) => (
          <div className="overflow-x-auto border-t border-line">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Market</th>
                  <th className="r">Long open interest</th>
                  <th className="r">Short open interest</th>
                  <th className="r">Long less short</th>
                  <th className="r">Long exposure</th>
                  <th className="r">Short exposure</th>
                  <th className="r">
                    <span className="inline-flex items-center gap-1">
                      Side cap used
                      <Tip label="About the side cap" align="right">
                        The fuller side&rsquo;s open interest against the market&rsquo;s cap per side (market.maxOiPerSide).
                      </Tip>
                    </span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {open.map((m) => (
                  <tr key={m.id}>
                    <td className="wide">{m.symbol}</td>
                    <td className="r num text-long">{fmtUsdc(m.longOi)}</td>
                    <td className="r num text-short">{fmtUsdc(m.shortOi)}</td>
                    <td className="r num">{fmtUsdc(m.longOi - m.shortOi, 2, { sign: true })}</td>
                    <td className="r num">{fmtUsdc(m.longExposure)}</td>
                    <td className="r num">{fmtUsdc(m.shortExposure)}</td>
                    <td className="r num">{fmtBpsShare(m.sideCapUsedBps)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </OpenOnly>
    </Section>
  );
}

// ─────────────────────────────── Reserved ───────────────────────────────

function Reserved({ r }: { r: SolvencyReport }) {
  const sym = useAppConfig().collateralSymbol;
  const s = r.reserved;
  return (
    <Section
      id="reserved"
      title="Reserved and set aside"
      intro={
        <>
          Traders&rsquo; margin and the escrow of their orders stay in the engine, not the vault, and never pay a winner. The vault keeps staker yield apart from its
          balance. Both contracts&rsquo; token balances are checked against their books.
        </>
      }
    >
      <div className="grid gap-px bg-line lg:grid-cols-2">
        <dl className="grid grid-cols-2 content-start gap-x-4 gap-y-4 bg-panel px-4 py-4">
          <p className="col-span-2 text-xs font-medium text-text">Held by the engine for traders</p>
          <Fig label="Position margin" value={fmtUsdc(s.positionMargin)} src={<Src s="markets" />} />
          <Fig
            label="Order escrow"
            value={fmtUsdc(s.orderEscrow)}
            testId="solvency-order-escrow"
            raw={s.orderEscrow}
            note={`${s.openOrders} open ${s.openOrders === 1 ? "order" : "orders"} (margin, fee budget, keeper fees), ${s.triggerOrders} take-profit, stop-loss or close (keeper fee)`}
            src={<Src s="orders" />}
          />
          <Fig label="Deferred payments" value={fmtUsdc(s.claimable)} note="Payouts a token transfer refused, and referral earnings, until claimed" src={<Src s="claimable" />} />
          <Fig
            label="Tokens held"
            value={fmtUsdc(s.engineBalance)}
            src={<Src s="engineBalance" />}
            note={
              <span className="inline-flex flex-wrap items-center gap-1.5">
                against {fmtUsdc(s.engineBooks)} of books <Check a={s.engineBalance} b={s.engineBooks} sym={sym} />
              </span>
            }
          />
          {s.ordersRead !== Number(s.orderCount) ? (
            <p className="col-span-2 text-2xs text-warn">
              {s.ordersRead} of {s.orderCount.toString()} orders were read.
            </p>
          ) : null}
        </dl>
        <dl className="grid grid-cols-2 content-start gap-x-4 gap-y-4 bg-panel px-4 py-4">
          <p className="col-span-2 text-xs font-medium text-text">In the vault</p>
          <Fig label="Staker yield, not yet claimed" value={fmtUsdc(s.stakerYield)} note="Owed to DRY stakers: not part of the vault assets" src={<Src s="stakerYield" />} />
          <Fig
            label="Tokens held"
            value={fmtUsdc(s.vaultBalance)}
            src={<Src s="vaultBalance" />}
            note={
              <span className="inline-flex flex-wrap items-center gap-1.5">
                against {fmtUsdc(s.vaultBooks)} (assets plus staker yield) <Check a={s.vaultBalance} b={s.vaultBooks} sym={sym} />
              </span>
            }
          />
          <Fig label="Withdrawal reserve" value={fmtUsdc(s.reservedLiquidity)} note="Kept back from withdrawals to back net exposure" src={<Src s="reservedLiquidity" />} />
          <Fig label="Free to withdraw" value={fmtUsdc(s.freeLiquidity)} src={<Src s="freeLiquidity" />} />
          <Fig
            label="Profit not paid in full, since launch"
            value={fmtUsdc(s.shortfall)}
            tone={s.shortfall > 0n ? "text-warn" : ""}
            src={<Src s="shortfall" />}
          />
        </dl>
      </div>
    </Section>
  );
}

// ─────────────────────────────── Liveness ───────────────────────────────

function Liveness({ r }: { r: SolvencyReport }) {
  const cfg = useAppConfig();
  const files = useKeeperFiles();
  const now = useNow(15_000);
  const maxAge = Number(r.liveness.maxPriceAge);
  const health = files.keeper.data;
  const tickAge = health?.last?.at ? Math.max(0, (now - health.last.at) / 1000) : null;
  // Snapshots arrive every 5 minutes: older than 12 means the keeper (or its status push) has stopped.
  const fresh = tickAge !== null && tickAge <= 12 * 60;
  const snap = files.snapshot.data?.status === "ready" ? files.snapshot.data.snapshot : null;
  const snapAge = snap?.updatedAt ? Math.max(0, (now - Date.parse(snap.updatedAt)) / 1000) : null;
  return (
    <Section
      id="liveness"
      title="Liveness"
      intro={
        <>
          A winner is paid when a position closes, which needs a price. Direct trades need one at most {maxAge} s old; keeper orders fill at the next price the keeper publishes
          (on a move, on a heartbeat and for every order).
        </>
      }
    >
      <div className="overflow-x-auto">
        <table className="data-table" data-testid="solvency-feeds">
          <thead>
            <tr>
              <th>Oracle feed</th>
              <th>Last published</th>
              <th className="r">Age at this block</th>
            </tr>
          </thead>
          <tbody>
            {r.liveness.feeds.map((f) => {
              const meta = feedMeta(f.id);
              const tone = f.age === null ? "bad" : f.age <= maxAge ? "ok" : f.age <= 120 ? "warn" : "bad";
              return (
                <tr key={f.id}>
                  <td className="wide">{meta ? `${meta.base}/${meta.quote}` : shortAddress(f.id)}</td>
                  <td className="num text-muted">{f.publishTime === null ? "never" : utcTime(f.publishTime, r.blockTime)}</td>
                  <td className="r">
                    <span className="inline-flex items-center gap-2">
                      <span className="status-dot" data-tone={tone} aria-hidden="true" />
                      <span className="num">{f.age === null ? "no price" : fmtAge(f.age)}</span>
                    </span>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <dl className="grid gap-x-6 gap-y-4 border-t border-line px-4 py-4 sm:grid-cols-3">
        <Fig
          label="Feeds fresh enough for a direct trade"
          value={`${r.liveness.feeds.filter((f) => f.age !== null && f.age <= maxAge).length} of ${r.liveness.feeds.length}`}
          note={`At most ${maxAge} s old at this block`}
          src={<Src s="feeds" />}
        />
        <div className="min-w-0">
          <dt className="text-xs text-muted">Keeper heartbeat</dt>
          <dd className="mt-0.5 flex items-center gap-2 text-[0.8125rem]">
            {files.keeperUrl === null ? (
              <span className="text-muted">Not published for this deployment</span>
            ) : health ? (
              <>
                <span className="status-dot" data-tone={health.ok && fresh ? "ok" : fresh ? "warn" : "bad"} aria-hidden="true" />
                <span>
                  {health.ok && fresh ? "Running" : fresh ? "Degraded" : "Not reporting"}
                  {tickAge !== null ? <span className="num text-faint"> · last tick {fmtAge(tickAge)} ago</span> : null}
                </span>
              </>
            ) : (
              <span className="text-muted">{files.keeper.isError ? "Could not be read" : files.keeper.isPending ? "Reading" : "No report yet"}</span>
            )}
          </dd>
          {files.keeperUrl ? (
            <dd className="mt-0.5 text-2xs">
              <a className="num text-faint underline decoration-dotted underline-offset-2 hover:text-muted" href={files.keeperUrl} target="_blank" rel="noreferrer">
                status/keeper.json
              </a>
            </dd>
          ) : null}
        </div>
        <div className="min-w-0">
          <dt className="text-xs text-muted">The keeper&rsquo;s snapshot of this page</dt>
          <dd className="mt-0.5 text-[0.8125rem]">
            {files.snapshotUrl === null ? (
              <span className="text-muted">Not published for this deployment</span>
            ) : snap ? (
              <span className="num">
                Block {snap.block.toLocaleString("en-US")}
                {snapAge !== null ? `, ${fmtAge(snapAge)} ago` : ""}: {fmtCoverage(snap.coverageBps)} covered
              </span>
            ) : (
              <span className="text-muted">
                {files.snapshot.data?.status === "mismatch" ? "Published for another deployment" : files.snapshot.isError ? "Could not be read" : files.snapshot.isPending ? "Reading" : "None published yet"}
              </span>
            )}
          </dd>
          {files.snapshotUrl ? (
            <dd className="mt-0.5 text-2xs">
              <a className="num text-faint underline decoration-dotted underline-offset-2 hover:text-muted" href={files.snapshotUrl} target="_blank" rel="noreferrer">
                status/solvency.json
              </a>{" "}
              <span className="text-faint">every 5 minutes, from keeper/src/solvency.mjs</span>
            </dd>
          ) : null}
        </div>
      </dl>
      <p className="border-t border-line px-4 py-2 text-2xs text-faint">
        Engine: {r.liveness.paused ? <span className="text-warn">paused, closes only</span> : "open"}. Closes, liquidations and settlement never pause. <Src s="paused" />{" "}
        {cfg.oracleMode === "publisher" ? "On testnet the keeper signs prices from the median of three exchanges." : ""}
      </p>
    </Section>
  );
}

// ─────────────────────────────── Check it yourself ───────────────────────────────

function CheckIt({ read, account }: { read: SolvencyRead; account: string | null }) {
  const cfg = useAppConfig();
  const [copied, setCopied] = useState(false);
  const r = read.report;
  const addresses = read.input.addresses;
  const commands = useMemo(
    () =>
      castCommands(cfg, addresses, r.block, {
        marketIds: r.markets.filter((m) => m.longOi > 0n || m.shortOi > 0n).map((m) => m.id),
        feedIds: r.liveness.feeds.map((f) => f.id),
        account,
      }),
    [cfg, addresses, r, account],
  );
  const contracts = [
    ["vault", addresses.vault],
    ["engine", addresses.engine],
    ["lens", addresses.lens],
    ["usdc", addresses.usdc],
    ["oracle", addresses.oracle],
  ] as const;
  return (
    <section className="panel" aria-labelledby="check-title" id="check">
      <details data-testid="solvency-check">
        <summary className="px-4 py-3">
          <span id="check-title" className="panel-title text-sm">
            Check it yourself
          </span>
          <span className="ml-2 text-[0.8125rem] text-muted">every read above, at block {r.block.toLocaleString("en-US")}</span>
        </summary>
        <div className="grid grid-cols-1 gap-3 border-t border-line px-4 py-4">
          <ul className="grid min-w-0 grid-cols-1 gap-1 text-[0.8125rem] sm:grid-cols-2 lg:grid-cols-3">
            {contracts.map(([key, address]) => (
              <li key={key} className="flex min-w-0 items-baseline gap-2">
                <span className="text-muted">{contractName(cfg, key)}</span>
                <a className="link num truncate text-xs" href={explorerLink(cfg, address)} target="_blank" rel="noreferrer">
                  {address}
                </a>
              </li>
            ))}
          </ul>
          <p className="text-[0.8125rem] text-muted">
            The engine is two contracts behind one address: views such as reservedLiquidity() and unrealizedTraderPnl() are answered by PerpEngineExt through the
            engine&rsquo;s address, so an explorer that only knows PerpEngine&rsquo;s ABI will not list them. With Foundry&rsquo;s cast every read works:
          </p>
          <div className="relative min-w-0">
            <pre className="max-h-80 overflow-auto rounded-[var(--radius-ui)] border border-line bg-bg p-3 text-2xs leading-relaxed text-muted">
              <code className="num">{commands}</code>
            </pre>
            <button
              type="button"
              className="btn btn-sm absolute right-2 top-2"
              onClick={() =>
                void navigator.clipboard
                  ?.writeText(commands)
                  .then(() => setCopied(true))
                  .catch(() => undefined)
              }
            >
              {copied ? "Copied" : "Copy"}
            </button>
          </div>
          <p className="text-2xs text-faint">
            A node keeps the state of recent blocks only; for an older block use an archive node. Amounts are {contractName(cfg, "usdc")} with 6 decimals, prices 18.
          </p>
        </div>
      </details>
    </section>
  );
}
