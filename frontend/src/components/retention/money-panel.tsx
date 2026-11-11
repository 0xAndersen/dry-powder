"use client";

import { AppLink } from "@/components/app-link";
import { useApp } from "@/components/providers";
import { useOwnAccount, useStreak } from "@/components/retention/hooks";
import { openRiskDesk } from "@/components/retention/open-desk";
import { StreakChip } from "@/components/retention/streak";
import { useLocalStore } from "@/hooks/use-local-store";
import { useNow } from "@/hooks/use-market-data";
import { prefs } from "@/lib/prefs";
import { isPaused } from "@/lib/retention-limits";
import { limitsInForce, riskDesk } from "@/lib/retention-store";

/** Simple's "Your money" panel: the process streak, the Risk Desk and the weekly review. */
export function MoneyPanelRetention() {
  const { config: cfg } = useApp();
  const own = useOwnAccount();
  const now = useNow(30_000) / 1000;
  const streak = useStreak(own, now);
  const [desk] = useLocalStore(riskDesk);
  const [p] = useLocalStore(prefs);
  const limits = limitsInForce(desk, p, now);
  const summary =
    desk && isPaused(desk, now) ? "paused" : limits.dailyLoss !== null ? `loss limit ${limits.dailyLoss.toLocaleString("en-US")} ${cfg.collateralSymbol} a day` : "no limits set";
  return (
    <div className="grid gap-2" data-testid="money-retention">
      {own ? <StreakChip streak={streak} /> : null}
      <button type="button" className="s-choice" onClick={openRiskDesk} data-testid="open-risk-desk">
        Risk Desk <span className="font-normal text-muted">· {summary}</span>
      </button>
      <AppLink route="review" className="s-choice flex items-center justify-center" data-testid="open-review">
        Your week
      </AppLink>
    </div>
  );
}
