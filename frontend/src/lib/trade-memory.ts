import type { NetworkMode } from "./config";
import type { EligibilityRecord } from "./first-trade";
import { createLocalStore } from "./storage";

/**
 * What this browser remembers about a trader's first steps, per chain and account (`${chainId}:${account}`), so
 * Practice and Live never share it: when they first traded, the newest close they have seen the result of, and
 * leverage eligibility above 1000x (Live only; kept here until accounts exist on mainnet).
 */
export const memoryKey = (chainId: number, account: string) => `${chainId}:${account.toLowerCase()}`;

const numberMap = (stored: unknown): Record<string, number> | null => {
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return null;
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(stored as Record<string, unknown>)) {
    if (/^\d+:0x[0-9a-f]{40}$/.test(k) && Number.isFinite(Number(v))) out[k] = Number(v);
  }
  return out;
};

/** Unix seconds of the first trade placed from this browser, by chain and account. */
export const firstTrades = createLocalStore<Record<string, number>>("dp:first-trade:v1", {}, numberMap);

/** Close time (chain seconds) of the newest closed trade whose result the trader has seen, by chain and account. */
export const seenCloses = createLocalStore<Record<string, number>>("dp:seen-closes:v1", {}, numberMap);

export const eligibility = createLocalStore<Record<string, EligibilityRecord>>("dp:leverage-eligibility:v1", {}, (stored) => {
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return null;
  const out: Record<string, EligibilityRecord> = {};
  for (const [k, v] of Object.entries(stored as Record<string, Partial<EligibilityRecord>>)) {
    if (!/^\d+:0x[0-9a-f]{40}$/.test(k) || !v || typeof v !== "object") continue;
    const passedAt = Number.isFinite(Number(v.passedAt)) && v.passedAt !== null ? Number(v.passedAt) : null;
    const failures = Array.isArray(v.failures) ? v.failures.map(Number).filter(Number.isFinite).slice(-5) : [];
    out[k] = { passedAt, failures };
  }
  return out;
});

/**
 * Agent Studio strategies saved to run on the other network ("Run this live" in Practice), keyed by the mode they
 * are for. The draft is the studio's own form; it is offered in the studio once that mode is open.
 */
export type SavedStrategy = {
  kind: string;
  /** The market's symbol: market ids differ between deployments, symbols do not. */
  symbol: string;
  form: Record<string, string | number | boolean>;
  savedAt: number;
  /** Chain it was tuned on (Practice). */
  fromChainId: number;
};

export const savedStrategies = createLocalStore<Partial<Record<NetworkMode, SavedStrategy[]>>>("dp:saved-strategies:v1", {}, (stored) => {
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return null;
  const out: Partial<Record<NetworkMode, SavedStrategy[]>> = {};
  for (const mode of ["practice", "live"] as const) {
    const list = (stored as Record<string, unknown>)[mode];
    if (!Array.isArray(list)) continue;
    out[mode] = list
      .filter((s): s is SavedStrategy => !!s && typeof s === "object" && typeof (s as SavedStrategy).kind === "string" && typeof (s as SavedStrategy).symbol === "string" && !!(s as SavedStrategy).form && typeof (s as SavedStrategy).form === "object")
      .map((s) => ({ ...s, savedAt: Number(s.savedAt) || 0, fromChainId: Number(s.fromChainId) || 0 }))
      .slice(-10);
  }
  return out;
});
