// Stores that predate Practice and Live, scoped by chain the way sessions are (lib/session.ts): each record names its
// chain, and readers keep to the current one. Records from before the split were made on the only chain the app knew
// then, Arc Testnet, so they count for Practice and never for Live. Plain functions, tested on their own.
import type { PendingTransfer } from "./cctp-core";

type TradeFrom = "account" | "wallet";

export const tradeFromKey = (chainId: number, owner: string) => `${chainId}:${owner.toLowerCase()}`;

/** The trade-from choice for `owner` on `chainId`; `legacy` (Practice) also accepts an owner-only entry. */
export function tradeFromFor(map: Readonly<Record<string, TradeFrom>>, chainId: number, owner: string, legacy: boolean): TradeFrom | undefined {
  return map[tradeFromKey(chainId, owner)] ?? (legacy ? map[owner.toLowerCase()] : undefined);
}

type Dismissable = { dismissed?: boolean; dismissedOn?: number[] };

/** The trader set the remembered referral aside on `chainId` (`practice`: the old one-chain flag counts there). */
export function referralDismissed(stored: Dismissable, chainId: number, practice: boolean): boolean {
  return (stored.dismissedOn ?? []).includes(chainId) || (practice && stored.dismissed === true);
}

/** `stored`, set aside on `chainId` only: the same referral is still offered on the other network. */
export function dismissReferral<T extends Dismissable>(stored: T, chainId: number): T {
  return { ...stored, dismissedOn: [...new Set([...(stored.dismissedOn ?? []), chainId])] };
}

/** The CCTP transfers headed to `chainId`; the ones recorded before they named a destination went to Arc Testnet. */
export function transfersTo<T extends Pick<PendingTransfer, "destChainId">>(list: readonly T[], chainId: number, practice: boolean): T[] {
  return list.filter((t) => (t.destChainId === undefined ? practice : t.destChainId === chainId));
}
