"use client";

import { useQuery } from "@tanstack/react-query";

/** One Hyperliquid perpetual's state, from its public info API (no key, open to browsers). */
export type PerpContext = {
  name: string;
  markPx: number;
  oraclePx: number;
  /** Mark against the oracle, in basis points: positive when the perp trades rich. */
  premiumBp: number;
  /** Hourly funding rate (a fraction; positive means longs pay shorts). */
  fundingHourly: number;
  openInterestUsd: number;
  dayVolumeUsd: number;
  maxLeverage: number;
};

/** The perps the depth view compares against: our underlyings, with PAXG standing in for gold as our oracle does. */
export const HL_NAMES = ["BTC", "ETH", "SOL", "PAXG"] as const;

const INFO_URL = "https://api.hyperliquid.xyz/info";

type Universe = { name: string; maxLeverage?: number }[];
type AssetCtx = { markPx?: string; oraclePx?: string; funding?: string; openInterest?: string; dayNtlVlm?: string };

/** Funding, open interest and premium on Hyperliquid, the largest on-chain perp venue, refreshed every 15 s. */
export function useHyperliquid(enabled = true) {
  return useQuery({
    queryKey: ["hyperliquid-ctx"],
    enabled,
    refetchInterval: 15_000,
    retry: 1,
    queryFn: async (): Promise<Map<string, PerpContext>> => {
      const r = await fetch(INFO_URL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ type: "metaAndAssetCtxs" }) });
      if (!r.ok) throw new Error(`Hyperliquid ${r.status}`);
      const [meta, ctxs] = (await r.json()) as [{ universe: Universe }, AssetCtx[]];
      const out = new Map<string, PerpContext>();
      meta.universe.forEach((u, i) => {
        if (!(HL_NAMES as readonly string[]).includes(u.name)) return;
        const c = ctxs[i] ?? {};
        const mark = Number(c.markPx);
        const oracle = Number(c.oraclePx);
        out.set(u.name, {
          name: u.name,
          markPx: mark,
          oraclePx: oracle,
          premiumBp: oracle > 0 ? ((mark - oracle) / oracle) * 1e4 : 0,
          fundingHourly: Number(c.funding),
          openInterestUsd: Number(c.openInterest) * mark,
          dayVolumeUsd: Number(c.dayNtlVlm),
          maxLeverage: u.maxLeverage ?? 0,
        });
      });
      return out;
    },
  });
}
