"use client";

import { fmtSpent, fmtWhen, money } from "@/components/retention/copy";

/** Where the layer's cards sit: under the header on phones, bottom right from `sm` up (toasts use bottom left). */
const PLACE = "fixed inset-x-3 top-[calc(3.75rem+env(safe-area-inset-top))] z-[55] sm:inset-x-auto sm:bottom-4 sm:right-4 sm:top-auto sm:w-[22rem]";

/**
 * The session check: after each stretch of active trading, the session's net result and the offer of a break.
 * Informative, not blocking: it never covers the screen and "Keep going" is one tap.
 */
export function SessionCheck({
  active,
  net,
  unrealised,
  sym,
  onBreak,
  onContinue,
  onDesk,
}: {
  active: number;
  /** Closed trades since the session started, after fees and funding. */
  net: bigint;
  unrealised: bigint;
  sym: string;
  onBreak: () => void;
  onContinue: () => void;
  onDesk: () => void;
}) {
  return (
    <div className={`${PLACE} panel p-3.5 shadow-[0_12px_32px_rgba(4,8,14,0.45)]`} role="region" aria-label="Session check" aria-live="polite" data-testid="session-check">
      <p className="text-[0.8125rem] font-semibold text-text">Session check: {fmtSpent(active)} of active trading</p>
      <p className="mt-1 text-[0.8125rem] text-muted" data-testid="session-check-net">
        Closed trades this session: <span className={`num ${net < 0n ? "text-short" : net > 0n ? "text-long" : "text-text"}`}>{money(net, sym, true)}</span> net, after fees and funding.
        {unrealised !== 0n ? (
          <>
            {" "}
            Open positions: <span className={`num ${unrealised < 0n ? "text-short" : "text-long"}`}>{money(unrealised, sym, true)}</span>.
          </>
        ) : null}
      </p>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <button type="button" className="btn btn-sm btn-primary" onClick={onBreak} data-testid="session-break">
          Take a 10-minute break
        </button>
        <button type="button" className="btn btn-sm" onClick={onContinue} data-testid="session-continue">
          Keep going
        </button>
        <button type="button" className="link ml-auto text-xs" onClick={onDesk}>
          Risk Desk
        </button>
      </div>
    </div>
  );
}

/** While a break runs: when it ends, and that closing still works. */
export function BreakBanner({ until, now, onHide }: { until: number; now: number; onHide: () => void }) {
  const left = Math.max(0, Math.ceil((until - now) / 60));
  return (
    <div className={`${PLACE} panel flex items-start gap-3 p-3 text-[0.8125rem]`} role="status" data-testid="break-banner">
      <p className="min-w-0 flex-1">
        <span className="font-semibold text-text">On a break until {fmtWhen(until, now)}</span>
        <span className="block text-muted">
          {left} min left. New positions wait; closing and managing positions still works.
        </span>
      </p>
      <button type="button" className="text-muted hover:text-text" aria-label="Hide" onClick={onHide}>
        {"✕"}
      </button>
    </div>
  );
}
