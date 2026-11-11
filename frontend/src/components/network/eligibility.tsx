"use client";

import { useEffect, useState } from "react";
import { useApp } from "@/components/providers";
import { Sheet } from "@/components/ui/sheet";
import { useLocalStore } from "@/hooks/use-local-store";
import { useWallet } from "@/hooks/use-wallet";
import { fmtClock } from "@/lib/format";
import { ELIGIBILITY_ABOVE, KNOWLEDGE_CHECK, eligibilityState, passesCheck, recordAttempt, type EligibilityState } from "@/lib/first-trade";
import { eligibility, memoryKey } from "@/lib/trade-memory";

const nowSeconds = () => Math.floor(Date.now() / 1000);

/** A clock that ticks once a minute, so a pending eligibility opens on screen without a reload. */
function useMinuteClock(): number {
  const [now, setNow] = useState(nowSeconds);
  useEffect(() => {
    const timer = setInterval(() => setNow(nowSeconds()), 30_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

export type Eligibility = {
  /** Live only: Practice keeps every leverage open. */
  applies: boolean;
  /** Leverage above 1000x is open to this trader (always true where it does not apply). */
  eligible: boolean;
  state: EligibilityState;
  /** Store key (chain and wallet), or null with no wallet signed in. */
  key: string | null;
};

/** Leverage above 1000x in Live: an eligibility the trader earns, kept per chain and wallet in this browser. */
export function useEligibility(): Eligibility {
  const { config: cfg } = useApp();
  const wallet = useWallet();
  const [records] = useLocalStore(eligibility);
  const now = useMinuteClock();
  const applies = cfg.network === "live";
  const key = wallet.address ? memoryKey(cfg.chainId, wallet.address) : null;
  const state = eligibilityState(key ? records[key] : undefined, now);
  return { applies, eligible: !applies || state.state === "eligible", state, key };
}

const when = (t: number) => {
  const sameDay = new Date(t * 1000).toDateString() === new Date().toDateString();
  return `${sameDay ? "today" : "tomorrow"} at ${fmtClock(t)}`;
};

/**
 * Leverage above 1000x, Live only: what it does in three questions, and a 24-hour wait after passing. Turning it off
 * is instant. No progress bar and nothing to celebrate: it is a permission, not a reward.
 */
export function EligibilitySheet({ onClose }: { onClose: () => void }) {
  const elig = useEligibility();
  const [, setRecords] = useLocalStore(eligibility);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [checked, setChecked] = useState(false);
  const key = elig.key;
  const all = KNOWLEDGE_CHECK.every((q) => answers[q.id]);

  const submit = () => {
    if (!key || !all) return;
    const passed = passesCheck(answers);
    setRecords((map) => ({ ...map, [key]: recordAttempt(map[key], passed, nowSeconds()) }));
    setChecked(true);
  };
  const turnOff = () => {
    if (!key) return;
    setRecords((map) => {
      const next = { ...map };
      delete next[key];
      return next;
    });
    setAnswers({});
    setChecked(false);
  };

  const s = elig.state;
  return (
    <Sheet title={`Leverage above ${ELIGIBILITY_ABOVE}x`} description="Live only. A trade this size closes on its own after a move of a few hundredths of a percent." onClose={onClose} testId="eligibility-sheet">
      <div className="grid gap-4 text-[0.8125rem]">
        {!key ? (
          <p className="text-muted">Sign in first: the check is kept for your wallet on this device.</p>
        ) : s.state === "eligible" ? (
          <>
            <p data-testid="eligibility-on">Leverage above {ELIGIBILITY_ABOVE}x is open for this wallet. Your own leverage cap in Settings still applies.</p>
            <button type="button" className="btn w-full" onClick={turnOff} data-testid="eligibility-off">
              Turn off leverage above {ELIGIBILITY_ABOVE}x
            </button>
          </>
        ) : s.state === "pending" ? (
          <>
            <p data-testid="eligibility-pending">
              Check passed. Leverage above {ELIGIBILITY_ABOVE}x opens {when(s.opensAt)}: a day to think it over, as for any step up in risk.
            </p>
            <button type="button" className="btn w-full" onClick={turnOff}>
              Cancel the request
            </button>
          </>
        ) : s.state === "retry-later" ? (
          <p data-testid="eligibility-retry">Two misses in a row. You can try again {when(s.until)}. Practice keeps every leverage open in the meantime, with practice dollars.</p>
        ) : (
          <>
            <p className="text-muted">Three questions about what such a trade does. Answer all three correctly and the higher range opens 24 hours later.</p>
            <ol className="grid gap-3">
              {KNOWLEDGE_CHECK.map((q, n) => {
                const wrong = checked && answers[q.id] !== q.answer;
                return (
                  <li key={q.id} className="grid gap-1.5">
                    <p className="font-medium text-text">
                      {n + 1}. {q.prompt}
                    </p>
                    <div role="radiogroup" aria-label={q.prompt} className="grid gap-1">
                      {q.options.map((o) => (
                        <label key={o.id} className="flex items-center gap-2">
                          <input
                            type="radio"
                            name={q.id}
                            value={o.id}
                            checked={answers[q.id] === o.id}
                            onChange={() => {
                              setAnswers((a) => ({ ...a, [q.id]: o.id }));
                              setChecked(false);
                            }}
                          />
                          {o.text}
                        </label>
                      ))}
                    </div>
                    {wrong ? <p className="text-xs text-warn">{q.why}</p> : null}
                  </li>
                );
              })}
            </ol>
            {checked ? <p className="text-xs text-muted">Not all three were right. The notes above explain each one.</p> : null}
            <button type="button" className="btn btn-primary w-full" disabled={!all} onClick={submit} data-testid="eligibility-submit">
              Check my answers
            </button>
          </>
        )}
      </div>
    </Sheet>
  );
}
