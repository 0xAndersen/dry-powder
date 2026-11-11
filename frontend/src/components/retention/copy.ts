// Words for the retention layer: plain, specific, sentence case, no guilt, no hype. Amounts are net and in the
// collateral unit; times are the trader's local clock unless they say UTC.
import { fmtUsdc } from "@/lib/format";
import type { Block } from "@/lib/retention-limits";
import type { StopEffect, Suggestion } from "@/lib/retention-week";

const DAY_FORMAT = new Intl.DateTimeFormat("en-GB", { weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false });
const DATE_FORMAT = new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hour12: false });
const CLOCK_FORMAT = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false });
const SHORT_DATE = new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });

/** "14:32" today, "Thu 14:32" within a week, "Thu 19 Nov, 14:32" beyond. */
export function fmtWhen(unixSeconds: number, nowSeconds = Date.now() / 1000): string {
  const d = new Date(unixSeconds * 1000);
  const today = new Date(nowSeconds * 1000);
  if (d.toDateString() === today.toDateString()) return CLOCK_FORMAT.format(d);
  if (Math.abs(unixSeconds - nowSeconds) < 6 * 86_400) return DAY_FORMAT.format(d);
  return DATE_FORMAT.format(d);
}

/** A week's dates in UTC, "Mon 9 Nov – Sun 15 Nov". */
export function fmtWeek(start: number): string {
  return `${SHORT_DATE.format(new Date(start * 1000))} – ${SHORT_DATE.format(new Date((start + 6 * 86_400) * 1000))}`;
}

/** "2 h 05 min", "42 min", "under a minute". */
export function fmtSpent(seconds: number): string {
  const m = Math.floor(seconds / 60);
  if (m < 1) return seconds > 0 ? "under a minute" : "none";
  const h = Math.floor(m / 60);
  return h > 0 ? `${h} h ${String(m % 60).padStart(2, "0")} min` : `${m} min`;
}

export const money = (amount: bigint, sym: string, sign = false) => `${fmtUsdc(amount, 2, { sign })} ${sym}`;

/** What the order button and the ticket say while a desk rule refuses new positions. */
export function blockText(block: Block, sym: string, now = Date.now() / 1000): string {
  switch (block.kind) {
    case "pause":
      return block.until === null ? "Paused on your Risk Desk until you lift it" : `Paused on your Risk Desk until ${fmtWhen(block.until, now)}`;
    case "break":
      return `On a break until ${fmtWhen(block.until ?? now, now)}. Closing still works`;
    case "dailyLoss":
      return `Daily loss limit reached (${money(-(block.used ?? 0n), sym)} today, limit ${money(block.limit ?? 0n, sym)}). New positions reopen at 00:00 UTC`;
    case "coolOff":
      return `Cooling off after a liquidation. New positions reopen at ${fmtWhen(block.until ?? now, now)}`;
    case "dailyMargin":
      return `Daily margin budget used (${money(block.used ?? 0n, sym)} of ${money(block.limit ?? 0n, sym)}). New positions reopen at 00:00 UTC`;
  }
}

export function stopEffectText(e: StopEffect, sym: string): string {
  switch (e.kind) {
    case "closed-by-stop":
      return `Your stop closed it at ${money(e.actual, sym)}: the loss you planned for.`;
    case "stop-in-place":
      return e.liquidated
        ? `A stop was in place, but the trade was liquidated before the stop filled, at ${money(e.actual, sym)}.`
        : `A stop was in place; the trade closed before the stop was reached, at ${money(e.actual, sym)}.`;
    case "half-margin":
      return `It had no stop. A stop at half the margin would have closed it at about ${money(e.withStop, sym)}, instead of ${money(e.actual, sym)}.`;
    case "smaller-than-half":
      return `It had no stop, and the loss stayed under half the margin, so a stop at half would not have changed it.`;
    case "unknown":
      return "This trade opened before the history read here, so its stop is not known.";
  }
}

export function suggestionText(s: Suggestion): { title: string; body: string } {
  switch (s.kind) {
    case "quiet":
      return { title: "Plan before the next trade", body: "No closed trades this week. When you trade, set the stop before you place it." };
    case "lower-leverage":
      return {
        title: "Use lower leverage",
        body: `${s.liquidations === 1 ? "A trade was" : `${s.liquidations} trades were`} liquidated${s.leverage !== null ? ` (up to ${s.leverage}x)` : ""}. Less leverage moves liquidation further away, so your stop can close the trade first.`,
      };
    case "stop-every-trade":
      return { title: "Put a stop on every trade", body: `${s.missing} of ${s.trades} trades had no stop when they ended. Set it before you place the trade.` };
    case "size-down":
      return { title: "Size so no single loss stands out", body: `Your biggest loss was ${s.ratio}x your typical one. Decide the most one trade may cost before you open it.` };
    case "shorter-sessions":
      return { title: "Set a session length", body: `You traded for ${fmtSpent(s.seconds)} this week. Pick a length before you start, and use the session check.` };
    case "journal":
      return { title: "Write one line per trade", body: `${s.noted} of ${s.trades} trades have a journal note. Why you entered is the part you will want next week.` };
    case "keep-going":
      return { title: "Keep the same process", body: "Every trade carried a stop. Review on the same day next week." };
  }
}
