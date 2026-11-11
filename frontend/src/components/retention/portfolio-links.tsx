"use client";

import type { Address } from "viem";
import { AppLink } from "@/components/app-link";
import { useStreak } from "@/components/retention/hooks";
import { openRiskDesk } from "@/components/retention/open-desk";
import { StreakChip, StreakWeeks } from "@/components/retention/streak";
import { useNow } from "@/hooks/use-market-data";

/** Portfolio: the account's process streak, the weekly review and the Risk Desk, in one quiet strip. */
export function PortfolioRetention({ address }: { address: Address }) {
  const now = useNow(60_000) / 1000;
  const streak = useStreak(address, now);
  return (
    <section className="panel flex flex-wrap items-center justify-between gap-3 px-3 py-2.5" aria-label="Process" data-testid="portfolio-retention">
      <div className="flex min-w-0 flex-wrap items-center gap-3">
        <StreakChip streak={streak} />
        {streak ? <StreakWeeks history={streak.history} /> : null}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <AppLink route="review" className="btn btn-sm" data-testid="portfolio-review">
          Your week
        </AppLink>
        <button type="button" className="btn btn-sm" onClick={openRiskDesk} data-testid="portfolio-risk-desk">
          Risk Desk
        </button>
      </div>
    </section>
  );
}
