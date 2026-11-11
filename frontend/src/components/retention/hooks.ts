"use client";

import { useEffect, useMemo } from "react";
import type { Address } from "viem";
import { useAppConfig } from "@/components/providers";
import { useAccountData } from "@/hooks/use-account-data";
import { useLocalStore } from "@/hooks/use-local-store";
import type { LogFeedHandle } from "@/hooks/use-log-feed";
import { useMarketData } from "@/hooks/use-market-data";
import { useAccountView } from "@/hooks/use-wallet";
import { challengeAttempts } from "@/lib/challenges";
import { valuePosition } from "@/lib/position";
import { DAY, dayFigures, lastLiquidation, utcDay, type DayFigures } from "@/lib/retention-limits";
import { accountKeyOf, tradeLedger, weekFacts, weekReviews } from "@/lib/retention-store";
import { computeStreak, type Streak } from "@/lib/retention-week";

/** The account this browser trades as (the trading account when one-tap trading is on), never a watched one. */
export function useOwnAccount(): Address | undefined {
  const view = useAccountView();
  return view.watching ? undefined : view.address;
}

export function useAccountKey(address: Address | undefined): string | null {
  const cfg = useAppConfig();
  return address ? accountKeyOf(cfg.chainId, cfg.perpEngine, address) : null;
}

/**
 * Today's figures since 00:00 UTC from an account feed, reading further back when the feed does not cover the
 * whole day yet (only when `wanted`, so a page without limits reads no more than it did).
 */
export function useDayFigures(feed: LogFeedHandle, chainNow: number, wanted: boolean): { today: DayFigures; lastLiquidation: number | null; dayStart: number } {
  const dayStart = utcDay(chainNow);
  const { phase, loadedFromTime, pending } = feed.status;
  useEffect(() => {
    if (wanted && phase === "live" && pending === 0 && loadedFromTime > dayStart) void feed.extend(Math.min(DAY, loadedFromTime - dayStart + 60));
  }, [wanted, phase, pending, loadedFromTime, dayStart]); // eslint-disable-line react-hooks/exhaustive-deps
  const today = useMemo(() => dayFigures(feed.events, dayStart), [feed.events, dayStart]);
  const last = useMemo(() => lastLiquidation(feed.events), [feed.events]);
  return { today, lastLiquidation: last, dayStart };
}

/** Open positions' PnL at current prices (after funding, before close fees), summed. */
export function useUnrealised(address: Address | undefined): bigint {
  const account = useAccountData(address);
  const { prices, params } = useMarketData();
  return useMemo(() => {
    if (!account.data || !params) return 0n;
    let total = 0n;
    for (const p of account.data.positions) {
      const value = valuePosition(p, prices.get(p.position.priceId.toLowerCase())?.mark ?? null, params.maxProfitMultiple);
      if (value.pnl !== null) total += value.pnl;
    }
    return total;
  }, [account.data, prices, params]);
}

/** The process streak of `address` on this deployment, from what this browser has recorded. */
export function useStreak(address: Address | undefined, nowSeconds: number): Streak | null {
  const cfg = useAppConfig();
  const key = useAccountKey(address);
  const [ledger] = useLocalStore(tradeLedger);
  const [reviews] = useLocalStore(weekReviews);
  const [attempts] = useLocalStore(challengeAttempts);
  const week = Math.floor(nowSeconds / 3_600);
  return useMemo(() => {
    if (!key || !address) return null;
    const mine = attempts.filter((a) => a.account === address.toLowerCase() && a.chainId === cfg.chainId && a.engine === cfg.perpEngine.toLowerCase());
    return computeStreak(weekFacts(ledger[key], reviews[key], mine, nowSeconds), nowSeconds);
    // Recomputed hourly at most; the stores re-render it when they change.
  }, [key, address, ledger, reviews, attempts, cfg.chainId, cfg.perpEngine, week]); // eslint-disable-line react-hooks/exhaustive-deps
}
