"use client";

import { useKeeperStatus } from "@/hooks/use-keeper-status";
import { feedMeta } from "@/lib/feeds";
import type { Instrument } from "@/lib/instruments";

/**
 * A typical one-minute move of a market's median, in basis points, from the keeper's last hour of prices (its 1 s
 * noise figure times the square root of 60). Null for crosses, before the keeper reports, or off testnet.
 */
export function useTypicalMinuteBp(instrument: Instrument | undefined): number | null {
  const keeper = useKeeperStatus();
  const base = instrument && instrument.quoteFeedId === null ? feedMeta(instrument.feedId)?.base : undefined;
  const sd1s = base ? (keeper.data as { noise?: Record<string, { sd1sBp?: number } | undefined> } | undefined)?.noise?.[base]?.sd1sBp : undefined;
  return sd1s !== undefined && sd1s > 0 ? sd1s * Math.sqrt(60) : null;
}

/** "673x a typical minute": how many typical one-minute moves fit in `distance` (a fraction of price). */
export function roomInMinutes(distance: number | null, minuteBp: number | null): string | null {
  if (distance === null || minuteBp === null || !(distance > 0)) return null;
  const n = (distance * 1e4) / minuteBp;
  return `${n < 10 ? n.toFixed(1) : Math.round(n).toLocaleString("en-US")}x a typical minute`;
}
