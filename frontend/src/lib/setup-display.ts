// What a one-signature set-up approves, in words, for every screen that asks for that signature: the sign-in sheet
// beside the wallet's own prompt, and the passkey wallet's approval step. Wallets show only the message's fixed text
// and a hash, so this is where a trader sees the key, its limits and its expiry before signing.
import { AGENT_SETUP_TEXT } from "./agent-setup";
import { fmtDuration, fmtUsdc, shortAddress } from "./format";

export type SetupLine = { label: string; value: string };
export type SetupView = { title: string; lines: SetupLine[] };

/** The set-up's limits as the trader reads them. `hash` is the end of the message, to match against the wallet's. */
export function setupLines(p: { agent: string; expiry: number; maxLeverage: number; maxMargin: bigint; hash: string; now: number }, symbol: string): SetupLine[] {
  const until = new Date(p.expiry * 1000).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  return [
    { label: "Trading key", value: `${shortAddress(p.agent)}, new, kept in this browser` },
    { label: "It may trade", value: `up to ${p.maxLeverage.toLocaleString("en-US")}x, at most ${fmtUsdc(p.maxMargin, 0)} ${symbol} margin per order` },
    { label: "Until", value: `${until} (${fmtDuration(Math.max(0, p.expiry - p.now))})` },
    { label: "It can never", value: "withdraw: only your wallet moves funds out" },
    { label: "Approval", value: `${p.hash.slice(0, 8)}…${p.hash.slice(-6)}, the end of the message` },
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

/**
 * The passkey wallet's description of a personal_sign request that is a set-up approval: the limits when this page
 * prepared it, a warning when it did not (a set-up from anywhere else could approve someone else's key).
 */
export function describeSetupMessage(text: string): SetupView | null {
  const known = pending.get(text);
  if (known) return known;
  if (!text.startsWith(AGENT_SETUP_TEXT)) return null;
  return {
    title: "Approve a trading key?",
    lines: [
      { label: "Warning", value: "This app did not prepare this approval. Reject it unless you started it yourself just now." },
      { label: "Message", value: text },
    ],
  };
}
