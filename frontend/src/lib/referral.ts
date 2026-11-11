import { getAddress, isAddress, type Address } from "viem";
import { hrefFor, staticBaseUrl, stickyQuery } from "./nav";
import { createLocalStore } from "./storage";

/**
 * Referrals (v3.2, roadmap 25 and 79). A link carrying `?ref=0x…` remembers who sent the visitor; once they trade,
 * the app offers to record that referrer on the engine (one transaction, once per trading account). From then on
 * the trader pays `referralDiscountBps` less on every fee and the referrer collects `referralShareBps` of it.
 * Front-ends, wallets and agent builders earn the same way: builder codes are referral links.
 *
 * The link names no chain, so who sent the visitor is remembered once; what the trader did with it is per chain
 * (`dismissedOn`): saying "Not now" in Practice still offers it in Live. Recording it happens on each engine.
 */
export type StoredReferral = {
  referrer: Address;
  at: number;
  /** Before Practice and Live: dismissed on the one chain the app knew then (Practice). */
  dismissed?: boolean;
  /** Chain ids where the trader said "Not now". */
  dismissedOn?: number[];
};

export const referralStore = createLocalStore<StoredReferral | null>("dp:referrer:v1", null, (stored) => {
  if (!stored || typeof stored !== "object") return null;
  const s = stored as Partial<StoredReferral>;
  if (typeof s.referrer !== "string" || !isAddress(s.referrer, { strict: false })) return null;
  const dismissedOn = Array.isArray(s.dismissedOn) ? s.dismissedOn.filter((c): c is number => Number.isSafeInteger(c) && c > 0).slice(-8) : [];
  return { referrer: getAddress(s.referrer), at: typeof s.at === "number" ? s.at : 0, dismissed: s.dismissed === true, dismissedOn };
});

/** The trader set this referral aside on `chainId` (`practice`: the legacy flag counts there). */
export function referralDismissed(stored: StoredReferral, chainId: number, practice: boolean): boolean {
  return (stored.dismissedOn ?? []).includes(chainId) || (practice && stored.dismissed === true);
}

/** `stored`, set aside on `chainId` only. */
export function dismissReferral(stored: StoredReferral, chainId: number): StoredReferral {
  return { ...stored, dismissedOn: [...new Set([...(stored.dismissedOn ?? []), chainId])] };
}

/** Reads `?ref=` from `search` and remembers it, unless a referral is already remembered (first touch wins). */
export function captureReferral(search: string): void {
  const raw = new URLSearchParams(search).get("ref");
  if (!raw || !isAddress(raw, { strict: false })) return;
  if (referralStore.get()) return;
  referralStore.set({ referrer: getAddress(raw), at: Math.floor(Date.now() / 1000) });
}

/**
 * The trade widget's snippet for a site that refers traders as `address` (docs/widget.md): an element for the card
 * and this deployment's `widget.js`, which frames the app's embed page next to it.
 */
export function widgetSnippet(address: Address, market = "BTC-USD-TURBO"): string {
  if (typeof window === "undefined") return "";
  const script = new URL("widget.js", staticBaseUrl(window.location)).toString();
  return `<div data-dry-powder data-market="${market}" data-ref="${address}"></div>\n<script src="${script}" async></script>`;
}

/** The link that refers others to the app as `address`: the app's home page with `?ref=`. */
export function referralLink(address: Address): string {
  if (typeof window === "undefined") return "";
  const query = stickyQuery(new URLSearchParams(window.location.search), { ref: address, account: null, address: null });
  try {
    return new URL(hrefFor("simple", query), window.location.href).toString();
  } catch {
    return window.location.href;
  }
}
