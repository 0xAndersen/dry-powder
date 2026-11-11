"use client";

import { useEffect, useId, useState, type ReactNode } from "react";
import { useConfig, useReadContract } from "wagmi";
import { useApp } from "@/components/providers";
import { ReviewReminder } from "@/components/retention/review-reminder";
import { blockText, fmtSpent, fmtWhen, money } from "@/components/retention/copy";
import { TxStatus } from "@/components/tx-status";
import { Sheet } from "@/components/ui/sheet";
import { useLocalStore } from "@/hooks/use-local-store";
import { useNow } from "@/hooks/use-market-data";
import { useTradingAccount } from "@/hooks/use-trading-account";
import { useTx } from "@/hooks/use-tx";
import { useWallet } from "@/hooks/use-wallet";
import { agentAccountAbi } from "@/lib/abi";
import { fmtUsdc } from "@/lib/format";
import { prefs } from "@/lib/prefs";
import {
  COOL_OFF_CHOICES,
  LIFT_DELAY,
  PAUSE_LENGTHS,
  PREF_KEYS,
  RAISE_DELAY,
  SESSION_CHOICES,
  cancelLift,
  cancelPending,
  chainBudgetState,
  deskBlock,
  isPaused,
  lossUse,
  pauseEnd,
  requestLift,
  requestLimit,
  startPause,
  units,
  type DayFigures,
  type Desk,
  type LimitKey,
} from "@/lib/retention-limits";
import type { SessionState } from "@/lib/retention-session";
import { initDesk, limitsInForce, riskDesk, writePrefs } from "@/lib/retention-store";
import { PUSH_DAILY_CAP } from "@/lib/retention-notify";
import { setDailyBudget } from "@/lib/strategy-actions";
import { uiMode } from "@/lib/ui-mode";

const LABEL: Record<LimitKey, string> = { dailyLoss: "Daily loss limit", dailyMargin: "Daily margin budget", coolOff: "Cool-off after a liquidation" };

function valueText(key: LimitKey, value: number | null, sym: string): string {
  if (value === null) return key === "coolOff" ? "no pause" : "no limit";
  if (key === "coolOff") return value < 60 ? `${value} min` : `${value / 60} h`;
  return `${value.toLocaleString("en-US")} ${sym} a day`;
}

function Section({ title, children, testId }: { title: string; children: ReactNode; testId?: string }) {
  return (
    <section className="border-t border-line pt-3 first:border-t-0 first:pt-0" data-testid={testId}>
      <h3 className="mb-1.5 text-xs font-semibold text-muted">{title}</h3>
      {children}
    </section>
  );
}

/** A pending raise: when it applies, and a way to cancel it. */
function PendingLine({ desk, limitKey, sym, onCancel }: { desk: Desk; limitKey: LimitKey; sym: string; onCancel: () => void }) {
  const p = desk.pending[limitKey];
  if (!p) return null;
  return (
    <p className="mt-1.5 text-xs text-warn" data-testid={`desk-pending-${limitKey}`}>
      Changes to {valueText(limitKey, p.value, sym)} on {fmtWhen(p.effectiveAt)}, 24 hours after you asked.{" "}
      <button type="button" className="link" onClick={onCancel}>
        Keep {valueText(limitKey, desk.applied[limitKey], sym)}
      </button>
    </p>
  );
}

/** An amount limit (loss or margin): the value in force, an editor, and the pending raise. */
function AmountLimit({ limitKey, desk, sym, onRequest }: { limitKey: "dailyLoss" | "dailyMargin"; desk: Desk; sym: string; onRequest: (key: LimitKey, value: number | null) => void }) {
  const id = useId();
  const current = desk.applied[limitKey];
  const [text, setText] = useState(current === null ? "" : String(current));
  useEffect(() => setText(current === null ? "" : String(current)), [current]);
  const n = Number(text.replace(/,/g, ""));
  const value = text.trim() === "" ? null : Number.isFinite(n) && n > 0 ? n : NaN;
  const invalid = Number.isNaN(value);
  const same = value === current;
  return (
    <form
      className="flex items-end gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (invalid || same) return;
        onRequest(limitKey, value as number | null);
        // The field shows the value in force; a raise that waits is shown under it.
        setText(current === null ? "" : String(current));
      }}
    >
      <label className="block min-w-0 flex-1" htmlFor={`${id}-v`}>
        <span className="field" data-invalid={invalid || undefined}>
          <input id={`${id}-v`} inputMode="decimal" autoComplete="off" placeholder="No limit" value={text} onChange={(event) => setText(event.target.value)} aria-label={LABEL[limitKey]} data-testid={`desk-${limitKey}-input`} />
          <span className="field-unit">{sym} a day</span>
        </span>
      </label>
      <button type="submit" className="btn h-9" disabled={invalid || same} data-testid={`desk-${limitKey}-save`}>
        Set
      </button>
    </form>
  );
}

/**
 * The margin budget on-chain: with one-tap trading on, the trading key's per-day agent budget
 * (`AgentAccount.setAgentBudget`) enforces it for every order the key signs, whatever app sends it.
 */
function ChainBudget({ budget, chainNow }: { budget: number | null; chainNow: number }) {
  const { config: cfg } = useApp();
  const wagmi = useConfig();
  const wallet = useWallet();
  const trading = useTradingAccount();
  const tx = useTx({ autoDismissMs: 8_000 });
  const session = trading.session;
  const enabled = trading.approved && session !== null;
  const read = useReadContract({
    address: session?.account,
    abi: agentAccountAbi,
    functionName: "budgets",
    args: session ? [session.agent] : undefined,
    chainId: cfg.chainId,
    query: { enabled, refetchInterval: 15_000 },
  });
  if (!trading.supported) return null;
  if (!enabled || !session) return <p className="mt-1.5 text-xs text-faint">With one-tap trading on, your trading key enforces this budget on-chain as well.</p>;
  const raw = read.data as readonly [bigint, number, bigint] | undefined;
  const perDay = raw ? raw[0] : null;
  const usedToday = raw && raw[1] === Math.floor(chainNow / 86_400) ? raw[2] : 0n;
  const state = chainBudgetState(budget, perDay);
  const sym = cfg.collateralSymbol;
  const apply = () =>
    void tx.run(async (api) => {
      if (!wallet.address) throw new Error("Connect the wallet that owns the trading account.");
      const amount = budget === null ? 0n : units(budget);
      await setDailyBudget({ wagmi, cfg, api, owner: wallet.address }, session.account, session.agent, amount, `Set your trading key's daily margin budget to ${fmtUsdc(amount, 0)} ${sym}`);
      void read.refetch();
      return "Your trading key now enforces the budget on-chain.";
    });
  return (
    <div className="mt-2 rounded-[var(--radius-ui)] border border-line bg-bg px-3 py-2 text-xs" data-testid="desk-chain-budget">
      <p className="text-muted">
        On-chain for your trading key:{" "}
        <span className="num text-text">{perDay === null ? "…" : perDay === 0n ? "no daily budget" : `${fmtUsdc(perDay, 0)} ${sym} a day, ${fmtUsdc(usedToday, 0)} used today (UTC)`}</span>
      </p>
      {state === "apply" ? (
        <div className="mt-1.5 flex flex-wrap items-center gap-2">
          <button type="button" className="btn btn-sm" onClick={apply} disabled={tx.busy || !trading.ownerConnected} data-testid="desk-chain-apply">
            Enforce {budget === null ? "no budget" : `${budget.toLocaleString("en-US")} ${sym}`} on-chain
          </button>
          <span className="text-faint">{trading.ownerConnected ? "One wallet confirmation." : "Connect the wallet that owns the trading account."}</span>
        </div>
      ) : state === "chain-tighter" ? (
        <p className="mt-1 text-faint">That is tighter than the desk, so it stays. Change it on the Agents page.</p>
      ) : null}
      <TxStatus state={tx.state} onDismiss={tx.reset} />
    </div>
  );
}

export type DeskFigures = {
  today: DayFigures;
  unrealised: bigint;
  lastLiquidation: number | null;
  session: SessionState | null;
  /** Closed trades' net since the session started. */
  sessionNet: bigint | null;
};

/**
 * The Risk Desk: the trader's own limits, run like a prop desk. Lowering a limit applies at once; raising one takes
 * 24 hours. A pause stops new positions in this app and takes 48 hours to lift. Closing always works.
 */
export function RiskDeskSheet({ onClose, figures, chainNow }: { onClose: () => void; figures: DeskFigures; chainNow: number }) {
  const { config: cfg } = useApp();
  const sym = cfg.collateralSymbol;
  const [desk] = useLocalStore(riskDesk);
  const [p] = useLocalStore(prefs);
  const [mode] = useLocalStore(uiMode);
  const nowMs = useNow(1_000);
  const now = nowMs / 1000;
  const [note, setNote] = useState<string | null>(null);
  const [pauseLength, setPauseLength] = useState<string>("1d");

  // Opened before the layer set the desk up (no wallet yet): set it up now, the same way.
  useEffect(() => {
    if (!riskDesk.get()) initDesk({ simple: mode === "simple", active: false, now: Date.now() / 1000 });
  }, [mode]);

  if (!desk) {
    return (
      <Sheet title="Risk Desk" onClose={onClose} testId="risk-desk">
        <p className="text-sm text-muted">Setting up your desk…</p>
      </Sheet>
    );
  }

  const limits = limitsInForce(desk, p, now);
  const block = deskBlock({ now, chainNow, desk, limits, today: figures.today, unrealised: figures.unrealised, lastLiquidation: figures.lastLiquidation });
  const result = figures.today.realised + figures.unrealised;
  const use = lossUse(limits.dailyLoss, figures.today, figures.unrealised);

  const update = (next: Desk) => riskDesk.set(next);
  const request = (key: LimitKey, value: number | null) => {
    const current = riskDesk.get();
    if (!current) return;
    const r = requestLimit(current, key, value, Date.now() / 1000);
    update(r.desk);
    // The desk first, then the app's settings, so the guard sees them agree.
    if (r.effect === "now" && PREF_KEYS.includes(key)) writePrefs({ [key]: r.desk.applied[key] });
    setNote(
      r.effect === "now"
        ? `${LABEL[key]}: ${valueText(key, r.desk.applied[key], sym)}, from now.`
        : `${LABEL[key]}: ${valueText(key, value, sym)} from ${fmtWhen(r.effectiveAt)}. Raising a limit takes ${RAISE_DELAY / 3_600} hours; until then ${valueText(key, r.desk.applied[key], sym)} applies.`,
    );
  };
  const cancel = (key: LimitKey) => {
    const current = riskDesk.get();
    if (current) update(cancelPending(current, key));
    setNote(`${LABEL[key]}: staying at ${valueText(key, desk.applied[key], sym)}.`);
  };
  const paused = isPaused(desk, now);
  const pauseUntil = desk.pause ? pauseEnd(desk.pause) : null;

  return (
    <Sheet
      title="Risk Desk"
      description="Your own limits, run like a pro desk. Lowering a limit is instant; raising one takes 24 hours. Closing positions always works."
      onClose={onClose}
      testId="risk-desk"
    >
      <div className="grid gap-4">
        <div className={`rounded-[var(--radius-ui)] border px-3 py-2.5 text-[0.8125rem] ${block ? "border-warn/60 bg-warn/10" : "border-line bg-bg"}`} role="status" aria-live="polite" data-testid="desk-status">
          <p className="font-semibold text-text">{block ? "Desk closed for new positions" : "Desk open"}</p>
          <p className="mt-0.5 text-muted">{block ? `${blockText(block, sym, now)}.` : "New positions are within your limits."}</p>
          {desk.origin === "defaults" ? <p className="mt-1 text-xs text-faint">New traders start with these limits on. Change any of them below.</p> : null}
        </div>
        {note ? (
          <p className="text-xs text-muted" role="status" data-testid="desk-note">
            {note}
          </p>
        ) : null}

        <Section title={LABEL.dailyLoss} testId="desk-daily-loss">
          <p className="mb-2 text-xs text-faint">New positions stop for the rest of the UTC day once today&rsquo;s result reaches this loss: closed trades after fees and funding, plus what open positions are down now.</p>
          <AmountLimit limitKey="dailyLoss" desk={desk} sym={sym} onRequest={request} />
          <PendingLine desk={desk} limitKey="dailyLoss" sym={sym} onCancel={() => cancel("dailyLoss")} />
          <div className="mt-2 flex items-center justify-between gap-3 text-xs">
            <span className="text-muted">Today</span>
            <span className={`num ${result < 0n ? "text-short" : result > 0n ? "text-long" : "text-muted"}`} data-testid="desk-today">
              {money(result, sym, true)}
              {limits.dailyLoss !== null ? <span className="text-faint"> of −{fmtUsdc(units(limits.dailyLoss))} allowed</span> : null}
            </span>
          </div>
          {use !== null ? (
            <div className="risk-strip mt-1.5" aria-hidden="true">
              <span style={{ width: `${Math.round(use * 100)}%`, background: use >= 1 ? "var(--color-short)" : use >= 0.75 ? "var(--color-hot)" : use >= 0.5 ? "var(--color-warn)" : "var(--color-long)" }} />
            </div>
          ) : null}
        </Section>

        <Section title={LABEL.dailyMargin} testId="desk-daily-margin">
          <p className="mb-2 text-xs text-faint">The most new margin you put up per UTC day. Margin coming back from closes does not refill it.</p>
          <AmountLimit limitKey="dailyMargin" desk={desk} sym={sym} onRequest={request} />
          <PendingLine desk={desk} limitKey="dailyMargin" sym={sym} onCancel={() => cancel("dailyMargin")} />
          <p className="mt-2 flex justify-between gap-3 text-xs">
            <span className="text-muted">Put up today</span>
            <span className="num">
              {fmtUsdc(figures.today.margin)} {sym}
              {limits.dailyMargin !== null ? <span className="text-faint"> of {fmtUsdc(units(limits.dailyMargin))}</span> : null}
            </span>
          </p>
          <ChainBudget budget={limits.dailyMargin} chainNow={chainNow} />
        </Section>

        <Section title="Session check" testId="desk-session">
          <div className="segmented" role="group" aria-label="Session check every">
            {SESSION_CHOICES.map((m) => (
              <button key={m} type="button" aria-pressed={desk.sessionMinutes === m} onClick={() => update({ ...desk, sessionMinutes: m })}>
                {m === 0 ? "Off" : m < 60 ? `${m} min` : m % 60 === 0 ? `${m / 60} h` : `${m} min`}
              </button>
            ))}
          </div>
          <p className="mt-1.5 text-xs text-faint">After each stretch of active trading, a short check shows your session&rsquo;s net result and offers a 10-minute break.</p>
          {figures.session ? (
            <p className="mt-1 text-xs text-muted" data-testid="desk-session-now">
              This session: {fmtSpent(figures.session.active)} of active trading
              {figures.sessionNet !== null ? `, ${money(figures.sessionNet, sym, true)} on closed trades` : ""}.
            </p>
          ) : null}
        </Section>

        <Section title={LABEL.coolOff} testId="desk-cool-off">
          <div className="segmented" role="group" aria-label={LABEL.coolOff}>
            {[null, ...COOL_OFF_CHOICES].map((m) => (
              <button key={m ?? "off"} type="button" aria-pressed={desk.applied.coolOff === m} onClick={() => desk.applied.coolOff !== m && request("coolOff", m)}>
                {m === null ? "No pause" : m < 60 ? `${m} min` : `${m / 60} h`}
              </button>
            ))}
          </div>
          <PendingLine desk={desk} limitKey="coolOff" sym={sym} onCancel={() => cancel("coolOff")} />
          <p className="mt-1.5 text-xs text-faint">
            {block?.kind === "coolOff" ? `Cooling off now: new positions reopen at ${fmtWhen(block.until ?? now)}.` : "No new positions for this long after a liquidation."}
          </p>
        </Section>

        <Section title="Pause trading" testId="desk-pause">
          {paused && desk.pause ? (
            <div className="grid gap-2">
              <p className="text-[0.8125rem]">
                Paused since {fmtWhen(desk.pause.since)}
                {pauseUntil !== null ? `, until ${fmtWhen(pauseUntil)}` : ", until you lift it"}.
              </p>
              {desk.pause.liftAt !== null ? (
                <p className="text-xs text-muted">
                  Lifting on {fmtWhen(desk.pause.liftAt)}.{" "}
                  <button type="button" className="link" onClick={() => update(cancelLift(desk))}>
                    Stay paused
                  </button>
                </p>
              ) : (
                <button type="button" className="btn btn-sm justify-self-start" onClick={() => update(requestLift(desk, Date.now() / 1000))} data-testid="desk-lift">
                  Lift the pause ({LIFT_DELAY / 3_600} hours from now)
                </button>
              )}
            </div>
          ) : (
            <div className="grid gap-2">
              <div className="segmented" role="group" aria-label="Pause for">
                {PAUSE_LENGTHS.map((l) => (
                  <button key={l.key} type="button" aria-pressed={pauseLength === l.key} onClick={() => setPauseLength(l.key)}>
                    {l.label}
                  </button>
                ))}
              </div>
              <button
                type="button"
                className="btn btn-sm justify-self-start"
                onClick={() => {
                  const length = PAUSE_LENGTHS.find((l) => l.key === pauseLength) ?? PAUSE_LENGTHS[0]!;
                  update(startPause(desk, Date.now() / 1000, length.seconds));
                  setNote(`Paused${length.seconds === null ? " until you lift it" : ` for ${length.label}`}. Lifting it early takes ${LIFT_DELAY / 3_600} hours.`);
                }}
                data-testid="desk-pause-start"
              >
                Pause trading
              </button>
            </div>
          )}
          <p className="mt-1.5 text-xs text-faint">
            This app enforces the pause on this device: it refuses new positions on every screen here. The contracts do not know about it, so another app, a script or the SDK could still trade. Lifting it takes {LIFT_DELAY / 3_600} hours from when you ask.
          </p>
        </Section>

        <Section title="Notifications" testId="desk-notifications">
          <p className="text-xs text-faint">
            At most {PUSH_DAILY_CAP} notifications a day reach your phone or desktop. Liquidation warnings always come through; then your own alerts and fills, then the weekly review. The rest wait in the app.
          </p>
          <ReviewReminder />
        </Section>

        {figures.session ? null : <p className="text-xs text-faint">Desk times are your local clock; days reset at 00:00 UTC.</p>}
      </div>
    </Sheet>
  );
}
