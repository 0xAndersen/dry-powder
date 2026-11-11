"use client";

import { useApp } from "@/components/providers";
import { openRiskDesk } from "@/components/retention/open-desk";
import { useLocalStore } from "@/hooks/use-local-store";
import { useNow } from "@/hooks/use-market-data";
import { prefs } from "@/lib/prefs";
import { isPaused } from "@/lib/retention-limits";
import { limitsInForce, riskDesk } from "@/lib/retention-store";

/** Settings' risk section: what is in force, and the way to the Risk Desk, where limits are changed. */
export function RiskDeskSummary({ onOpen }: { onOpen?: () => void }) {
  const { config: cfg } = useApp();
  const sym = cfg.collateralSymbol;
  const [desk] = useLocalStore(riskDesk);
  const [p] = useLocalStore(prefs);
  const now = useNow(30_000) / 1000;
  const l = limitsInForce(desk, p, now);
  const parts = [
    l.dailyLoss !== null ? `loss limit ${l.dailyLoss.toLocaleString("en-US")} ${sym} a day` : "no loss limit",
    l.dailyMargin !== null ? `margin budget ${l.dailyMargin.toLocaleString("en-US")} ${sym} a day` : null,
    l.coolOff !== null ? `${l.coolOff < 60 ? `${l.coolOff} min` : `${l.coolOff / 60} h`} cool-off after a liquidation` : null,
    desk && isPaused(desk, now) ? "paused" : null,
  ].filter((x): x is string => x !== null);
  return (
    <div className="grid gap-2" data-testid="settings-risk-desk">
      <p className="text-[0.8125rem] text-text">{parts.join(", ").replace(/^./, (c) => c.toUpperCase())}.</p>
      <p className="text-xs text-faint">Limits live on the Risk Desk: lowering one is instant, raising one takes 24 hours, and closing positions always works.</p>
      <button
        type="button"
        className="btn btn-sm justify-self-start"
        onClick={() => {
          onOpen?.();
          openRiskDesk();
        }}
        data-testid="settings-open-risk-desk"
      >
        Open the Risk Desk
      </button>
    </div>
  );
}
