// What a one-signature set-up approves, in words, for every screen that asks for that signature: the sign-in sheet
// beside the wallet's own prompt, and the passkey wallet's approval step. A wallet can show the message but cannot
// check what its hash commits to, so the app shows the key, its limits and its expiry from the very parameters it
// hashed. Nothing here depends on the message's wording (agentSetupMessage builds it).
import { fmtDuration, fmtUsdc, shortAddress } from "./format";

export type SetupLine = { label: string; value: string };
export type SetupView = { title: string; lines: SetupLine[] };

/** "7 days", "1 day"; shorter spans as a countdown. */
export function durationWords(seconds: number): string {
  const days = Math.round(seconds / 86_400);
  return seconds >= 86_400 - 60 ? `${days} day${days === 1 ? "" : "s"}` : fmtDuration(seconds);
}

/**
 * The set-up's limits as the trader reads them. `hashShown`: the message carries the set-up hash, so its last
 * characters are listed to match against the wallet's prompt.
 */
export function setupLines(
  p: { agent: string; expiry: number; maxLeverage: number; maxMargin: bigint; hash: string; hashShown: boolean; now: number },
  symbol: string,
): SetupLine[] {
  const until = new Date(p.expiry * 1000).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  return [
    { label: "Trading key", value: `${shortAddress(p.agent)}, new, kept in this browser` },
    { label: "It may trade", value: `up to ${p.maxLeverage.toLocaleString("en-US")}x, at most ${fmtUsdc(p.maxMargin, 0)} ${symbol} margin per order` },
    { label: "Until", value: `${until} (${durationWords(Math.max(0, p.expiry - p.now))})` },
    { label: "It can never", value: "withdraw: only your wallet moves funds out" },
    ...(p.hashShown ? [{ label: "Code in the message", value: `${p.hash.slice(0, 8)}…${p.hash.slice(-6)}` }] : []),
  ];
}

// Set-ups this page prepared and is waiting to have signed, by their exact message.
const pending = new Map<string, SetupView>();

export function rememberSetup(message: string, view: SetupView): void {
  pending.set(message, view);
}

export function forgetSetup(message: string): void {
  pending.delete(message);
}

/** The passkey wallet's description of a personal_sign request that is a set-up this page prepared, else null. */
export function describeSetupMessage(text: string): SetupView | null {
  return pending.get(text) ?? null;
}
