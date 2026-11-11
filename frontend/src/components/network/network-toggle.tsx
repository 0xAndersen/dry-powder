"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useNetwork } from "@/components/network/network-context";
import { Sheet } from "@/components/ui/sheet";
import { useLocalStore } from "@/hooks/use-local-store";
import type { NetworkMode } from "@/lib/config";
import { LIVE_LOCKED_TEXT, NETWORK_LABEL, liveConfirmations } from "@/lib/network";
import { prefs } from "@/lib/prefs";

function LockIcon() {
  return (
    <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="5" y="11" width="14" height="10" rx="2" />
      <path d="M8 11V8a4 4 0 0 1 8 0v3" />
    </svg>
  );
}

/**
 * Practice | Live, in the Simple and Advanced headers. Practice is the default. Live is locked while no live
 * deployment is configured; the first switch to it asks for confirmation and offers loss limits. Going back to
 * Practice is instant: lowering risk never waits. `tight`: narrower segments below the widest screens (Advanced header).
 */
export function NetworkToggle({ className = "", tight = false }: { className?: string; tight?: boolean }) {
  const net = useNetwork();
  const [confirmations, setConfirmations] = useLocalStore(liveConfirmations);
  const [lockedOpen, setLockedOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const liveKey = net.live ? String(net.live.chainId) : null;

  // Where the note goes: under the toggle, kept on screen (on phones the toggle sits at the left of the header).
  const [place, setPlace] = useState<{ left: number; width: number } | null>(null);

  useEffect(() => {
    if (!lockedOpen) return;
    const onPointer = (event: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setLockedOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setLockedOpen(false);
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [lockedOpen]);

  useLayoutEffect(() => {
    if (!lockedOpen) return;
    const fit = () => {
      const root = rootRef.current;
      if (!root) return;
      const box = root.getBoundingClientRect();
      const viewport = document.documentElement.clientWidth;
      const width = Math.min(288, viewport - 32);
      const left = Math.max(16, Math.min(box.right - width, viewport - 16 - width));
      setPlace({ left: left - box.left, width });
    };
    fit();
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  }, [lockedOpen]);

  const pick = (mode: NetworkMode) => {
    if (mode === net.mode) return;
    if (mode === "practice") {
      net.setMode("practice");
      return;
    }
    if (!net.live || !liveKey) {
      setLockedOpen((v) => !v);
      return;
    }
    if (confirmations[liveKey]) net.setMode("live");
    else setConfirming(true);
  };

  const locked = !net.live;
  return (
    <div className={`relative ${className}`} ref={rootRef}>
      <div className="mode-switch net-switch" role="group" aria-label="Practice or Live" data-tight={tight ? "" : undefined} data-testid="network-toggle" data-mode={net.mode}>
        <button type="button" aria-pressed={net.mode === "practice"} data-net="practice" onClick={() => pick("practice")} data-testid="network-practice">
          {NETWORK_LABEL.practice}
        </button>
        {/* Locked is not disabled: the button still works, and says why Live is not open yet. */}
        <button
          type="button"
          aria-pressed={net.mode === "live"}
          aria-expanded={locked ? lockedOpen : undefined}
          data-net="live"
          data-locked={locked ? "" : undefined}
          title={locked ? LIVE_LOCKED_TEXT : "Real USDC on Arc"}
          onClick={() => pick("live")}
          data-testid="network-live"
        >
          {locked ? <LockIcon /> : null}
          {NETWORK_LABEL.live}
          {locked ? <span className="sr-only">: locked. {LIVE_LOCKED_TEXT}.</span> : null}
        </button>
      </div>
      {lockedOpen ? (
        <div
          role="status"
          className={`panel absolute top-full z-40 mt-2 p-3 text-[0.8125rem] shadow-[0_12px_32px_rgba(4,8,14,0.35)] ${place ? "" : "right-0 w-[min(18rem,calc(100vw-2rem))]"}`}
          style={place ? { left: place.left, width: place.width } : undefined}
          data-testid="live-locked"
        >
          <p className="font-semibold text-text">{LIVE_LOCKED_TEXT}.</p>
          <p className="mt-1 text-muted">Until then everything here uses practice dollars on Arc Testnet: the same markets and rules, no real money.</p>
        </div>
      ) : null}
      {confirming && net.live && liveKey ? (
        <LiveConfirmSheet
          symbol={net.live.collateralSymbol}
          onClose={() => setConfirming(false)}
          onConfirm={() => {
            setConfirmations((map) => ({ ...map, [liveKey]: Date.now() }));
            setConfirming(false);
            net.setMode("live");
          }}
        />
      ) : null}
    </div>
  );
}

const PAUSES = [15, 60, 240] as const;

const pauseText = (minutes: number) => (minutes < 60 ? `${minutes} min` : `${minutes / 60} h`);

/**
 * The first switch to Live: what changes, and the trader's own limits before the first real trade. The values in
 * force live in the app's settings (prefs), which the Risk Desk (components/retention) guards: a lower limit
 * applies at once; a higher one written here is rolled back and applies 24 hours later, as anywhere else.
 */
function LiveConfirmSheet({ symbol, onClose, onConfirm }: { symbol: string; onClose: () => void; onConfirm: () => void }) {
  const [p] = useLocalStore(prefs);
  const inForce = p.dailyLossLimit !== null || p.coolOffMinutes !== null;
  const [withLimits, setWithLimits] = useState(true);
  const [lossText, setLossText] = useState(p.dailyLossLimit !== null ? String(p.dailyLossLimit) : "50");
  const [pause, setPause] = useState<number>(p.coolOffMinutes ?? 60);
  const loss = Number(lossText.replace(/,/g, ""));
  const lossValid = lossText.trim() !== "" && Number.isFinite(loss) && loss > 0;
  const current = [
    p.dailyLossLimit !== null ? `${p.dailyLossLimit} ${symbol} a day` : null,
    p.coolOffMinutes !== null ? `a ${pauseText(p.coolOffMinutes)} pause after a liquidation` : null,
  ].filter(Boolean);

  const confirm = () => {
    if (withLimits) {
      if (!lossValid) return;
      prefs.set((prev) => ({ ...prev, dailyLossLimit: loss, coolOffMinutes: pause }));
    }
    onConfirm();
  };

  return (
    <Sheet
      title="Switch to Live trading"
      description={`Live trades use real ${symbol} on Arc. What you put in a trade can be lost.`}
      onClose={onClose}
      testId="live-confirm"
      footer={
        <div className="grid gap-2">
          <button type="button" className="btn btn-primary btn-lg w-full" disabled={withLimits && !lossValid} onClick={confirm} data-testid="live-confirm-yes">
            {withLimits ? "Set my limits and go live" : inForce ? "Go live with my current limits" : "Go live without limits"}
          </button>
          <button type="button" className="btn btn-lg w-full" onClick={onClose} data-testid="live-confirm-no">
            Stay in Practice
          </button>
        </div>
      }
    >
      <div className="grid gap-4 text-[0.8125rem]">
        <ul className="grid gap-1.5 text-muted">
          <li>
            <span className="text-text">Real money.</span> Deposits, network fees and every trade are real.
          </li>
          <li>
            <span className="text-text">Practice stays as it is.</span> Your practice balance, trades and history stay in Practice; switch back any time.
          </li>
          <li>
            <span className="text-text">Your settings come with you:</span> watchlist, layout and trade defaults.
          </li>
        </ul>

        <section className="grid gap-3 rounded-[var(--radius-ui)] border border-line p-3" aria-label="Loss limits">
          <label className="flex items-start gap-3">
            <input type="checkbox" className="check mt-0.5" checked={withLimits} onChange={(event) => setWithLimits(event.target.checked)} data-testid="live-limits" />
            <span>
              <span className="block font-medium text-text">{inForce ? "Check my loss limits first" : "Set loss limits first"}</span>
              <span className="block text-xs text-muted">
                Your own rules, enforced by this app. Lowering a limit applies now; raising one takes 24 hours (Risk Desk).
              </span>
            </span>
          </label>
          {withLimits ? (
            <>
              <label className="block">
                <span className="field-label">Stop opening new trades for the day after losing</span>
                <span className="field" data-invalid={!lossValid}>
                  <input inputMode="decimal" value={lossText} onChange={(event) => setLossText(event.target.value)} aria-label="Daily loss limit" data-testid="live-daily-loss" />
                  <span className="field-unit">{symbol} / day (UTC)</span>
                </span>
              </label>
              <div>
                <span className="field-label">After a liquidation, pause new trades for</span>
                <div className="segmented" role="group" aria-label="Pause after a liquidation">
                  {PAUSES.map((m) => (
                    <button key={m} type="button" aria-pressed={pause === m} onClick={() => setPause(m)}>
                      {pauseText(m)}
                    </button>
                  ))}
                </div>
              </div>
              <p className="text-xs text-faint">These limits apply in Practice too, so practice feels like the real thing.</p>
            </>
          ) : inForce ? (
            <p className="text-xs text-muted">Your limits stay as they are: {current.join(" and ")}.</p>
          ) : (
            <p className="text-xs text-warn">Without limits nothing stops a bad day but you. You can set them later in the Risk Desk.</p>
          )}
        </section>
      </div>
    </Sheet>
  );
}
