"use client";

import { useState } from "react";
import { useNetwork } from "@/components/network/network-context";
import { useApp } from "@/components/providers";
import { useLocalStore } from "@/hooks/use-local-store";
import { LIVE_LOCKED_TEXT } from "@/lib/network";
import { TEMPLATES } from "@/lib/strategies";
import { savedStrategies, type SavedStrategy } from "@/lib/trade-memory";

const kindTitle = (kind: string) => TEMPLATES.find((t) => t.key === kind)?.title ?? kind;
const day = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short" });

/**
 * "Run this live": in Practice, keeps the studio's configuration for the Live side (this browser, keyed by mode);
 * in Live, offers what was kept so it can be loaded, checked against live prices and launched with real USDC. Nothing
 * is launched by saving: launching in Live is its own explained set of signatures.
 */
export function RunLive({
  kind,
  symbol,
  form,
  onLoad,
}: {
  kind: string;
  symbol: string | undefined;
  form: Record<string, string | number | boolean> | null;
  onLoad: (saved: SavedStrategy) => void;
}) {
  const { config: cfg } = useApp();
  const net = useNetwork();
  const [saved, setSaved] = useLocalStore(savedStrategies);
  const [note, setNote] = useState<string | null>(null);
  const forLive = saved.live ?? [];

  if (cfg.network === "practice") {
    const save = () => {
      if (!form || !symbol) return;
      const entry: SavedStrategy = { kind, symbol, form, savedAt: Date.now(), fromChainId: cfg.chainId };
      setSaved((all) => ({ ...all, live: [...(all.live ?? []).filter((s) => !(s.kind === kind && s.symbol === symbol)), entry].slice(-10) }));
      setNote(
        net.live
          ? `Saved for Live: ${kindTitle(kind)} on ${symbol}. Switch to Live and it is waiting in the studio.`
          : `Saved for Live: ${kindTitle(kind)} on ${symbol}. ${LIVE_LOCKED_TEXT}; it will be waiting in the studio.`,
      );
    };
    return (
      <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1.5 border-t border-line pt-3" data-testid="run-live">
        <button type="button" className="btn btn-sm" onClick={save} disabled={!form || !symbol} data-testid="run-live-save">
          Run this live
        </button>
        <span className="text-xs text-muted" role="status" data-testid="run-live-note">
          {note ?? "Keeps these settings for Live, to check and launch there with real USDC when you are ready."}
        </span>
      </div>
    );
  }

  if (forLive.length === 0) return null;
  const remove = (s: SavedStrategy) => setSaved((all) => ({ ...all, live: (all.live ?? []).filter((x) => x !== s && !(x.kind === s.kind && x.symbol === s.symbol && x.savedAt === s.savedAt)) }));
  return (
    <div className="mt-3 grid gap-1.5 border-t border-line pt-3 text-[0.8125rem]" data-testid="run-live-saved">
      <p className="text-muted">Saved from Practice to run live. Loading one fills the studio; nothing launches until you sign.</p>
      <ul className="grid gap-1">
        {[...forLive].reverse().map((s) => (
          <li key={`${s.kind}-${s.symbol}-${s.savedAt}`} className="flex flex-wrap items-center justify-between gap-2">
            <span>
              {kindTitle(s.kind)} on {s.symbol}
              <span className="text-faint">, saved {day.format(new Date(s.savedAt))}</span>
            </span>
            <span className="flex gap-1.5">
              <button type="button" className="btn btn-sm" onClick={() => onLoad(s)}>
                Load
              </button>
              <button type="button" className="btn btn-sm btn-ghost" onClick={() => remove(s)}>
                Remove
              </button>
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
