"use client";

import { useAppConfig } from "@/components/providers";
import { blockText } from "@/components/retention/copy";
import { useDayFigures, useOwnAccount, useUnrealised } from "@/components/retention/hooks";
import { useLocalStore } from "@/hooks/use-local-store";
import type { LogFeedHandle } from "@/hooks/use-log-feed";
import { useNow } from "@/hooks/use-market-data";
import { prefs } from "@/lib/prefs";
import { deskBlock } from "@/lib/retention-limits";
import { limitsInForce, riskDesk } from "@/lib/retention-store";

/**
 * The trader's own limits, from the Risk Desk (components/retention/risk-desk.tsx): a pause, a break, the daily loss
 * limit (closed trades since 00:00 UTC plus open positions now), the cool-off after a liquidation and the daily
 * margin budget. Returns the sentence to show while new positions are refused, or null. Reads the account's own
 * history from `feed`, reading back to 00:00 UTC when a daily limit is set.
 */
export function useRiskLimits(feed: LogFeedHandle, chainNow: number): string | null {
  const cfg = useAppConfig();
  const [preferences] = useLocalStore(prefs);
  const [desk] = useLocalStore(riskDesk);
  const now = useNow(5_000) / 1000;
  const limits = limitsInForce(desk, preferences, now);
  const { today, lastLiquidation } = useDayFigures(feed, chainNow, limits.dailyLoss !== null || limits.dailyMargin !== null);
  const unrealised = useUnrealised(useOwnAccount());
  const block = deskBlock({ now, chainNow, desk, limits, today, unrealised, lastLiquidation });
  return block ? blockText(block, cfg.collateralSymbol, now) : null;
}
