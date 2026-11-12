import type { NetworkMode } from "./config";
import { createLocalStore } from "./storage";

/**
 * Practice or Live, remembered in this browser. Practice is the default and what a first visit sees; Live applies
 * only when the deployment names one (config.json `networks.live`) and the trader has confirmed it once.
 */
export const networkMode = createLocalStore<NetworkMode>("dp:network:v1", "practice", (stored) => (stored === "practice" || stored === "live" ? stored : null));

/** When the trader first confirmed Live (unix ms), by live chain id: the confirmation is asked once per chain. */
export const liveConfirmations = createLocalStore<Record<string, number>>("dp:live-confirmed:v1", {}, (stored) => {
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return null;
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(stored as Record<string, unknown>)) if (/^\d+$/.test(k) && Number.isFinite(Number(v))) out[k] = Number(v);
  return out;
});

/** The words for the mode, in one place. */
export const NETWORK_LABEL: Record<NetworkMode, string> = { practice: "Practice", live: "Live" };

/** Why Live is locked while no live deployment exists. */
export const LIVE_LOCKED_TEXT = "Live trading opens after the mainnet audit";
