"use client";

import { AppLink } from "@/components/app-link";
import { fmtWeek } from "@/components/retention/copy";
import type { Streak, StreakWeek, WeekState } from "@/lib/retention-week";

export function streakText(streak: Streak | null): string {
  if (!streak || streak.status === "new") return "Process streak: starts this week";
  const weeks = `${streak.weeks} week${streak.weeks === 1 ? "" : "s"}`;
  return streak.status === "paused" ? `Process streak: ${weeks}, paused` : `Process streak: ${weeks}`;
}

const WHY = "Weeks of good process: every trade with a stop, a reviewed week, or practice. Never volume, trade count or results.";

/** The small streak chip: a count of good-process weeks, nothing to lose, a link to the weekly review. */
export function StreakChip({ streak, className = "" }: { streak: Streak | null; className?: string }) {
  return (
    <AppLink
      route="review"
      className={`inline-flex h-8 items-center gap-2 self-start rounded-full border border-line bg-raised px-3 text-xs font-medium text-text hover:border-line-strong ${className}`}
      title={WHY}
      data-testid="streak-chip"
    >
      <span className="status-dot" data-tone={streak?.status === "active" ? "ok" : undefined} aria-hidden="true" />
      <span className="num">{streakText(streak)}</span>
    </AppLink>
  );
}

const STATE_LABEL: Record<WeekState, string> = {
  counted: "Counted",
  rest: "Quiet week: the streak waited",
  frozen: "Freeze used: the streak carried on",
  paused: "Paused: the next good week resumes it",
  open: "Still open",
};

const STATE_STYLE: Record<WeekState, string> = {
  counted: "bg-long border-long",
  rest: "bg-transparent border-line-strong",
  frozen: "bg-accent/40 border-accent",
  paused: "bg-transparent border-warn",
  open: "bg-transparent border-dashed border-faint",
};

/** The last weeks as dots, oldest first, each with what it was. */
export function StreakWeeks({ history, max = 8 }: { history: readonly StreakWeek[]; max?: number }) {
  const shown = history.slice(-max);
  if (shown.length === 0) return null;
  return (
    <ol className="flex flex-wrap items-center gap-1.5" aria-label="Recent weeks" data-testid="streak-weeks">
      {shown.map((w) => (
        <li key={w.key} title={`${fmtWeek(w.start)}: ${STATE_LABEL[w.state]}${w.reasons.length > 0 ? ` (${w.reasons.join(", ")})` : ""}`} className="flex items-center">
          <span className={`inline-block h-3 w-3 rounded-full border ${STATE_STYLE[w.state]}`} aria-hidden="true" />
          <span className="sr-only">
            {fmtWeek(w.start)}: {STATE_LABEL[w.state]}
          </span>
        </li>
      ))}
    </ol>
  );
}

export const STREAK_RULES = [
  "A week counts when every closed trade carried a stop, when you review it, or when you practise in a challenge.",
  "A quiet week only waits. One freeze a month covers a week that did not count; after that the streak pauses and keeps its count.",
  "You can review last week until the end of this one.",
] as const;
