// The one-signature set-up relay from the app's side (docs/sign-to-trade.md; the server is keeper/src/setup-relay.mjs):
// where it is, whether it serves this deployment right now, and the set-up request. No app imports, so node --test
// can load it.
import type { Address, Hex } from "viem";

/** GET <relay>/setup/health */
export type RelayHealth = {
  ok: boolean;
  chainId: number;
  factory: string;
  relayer: string;
  /** Native USDC the relayer holds, as a decimal string. */
  balance: string | null;
  /** Native USDC each new key gets for gas. */
  agentGas: string;
  /** Practice dollars minted into a new account ("0" on a live deployment). */
  practiceDollars: string;
  limits?: { perIpPerHour?: number; perOwnerPerDay?: number; maxLeverage?: number | null; maxExpiryDays?: number; deadlineMinutes?: number };
};

/** A relay that answered healthy for this chain and factory. */
export type Relay = { url: string; health: RelayHealth };

/** Arc Testnet: the only chain whose hosted keeper (status/keeper.json) can name a relay. */
const ARC_TESTNET = 5_042_002;
const LOCAL = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i;

/** An https URL (or http on this machine) without a trailing slash, or null. */
export function relayBase(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.trim() === "") return null;
  const text = raw.trim().replace(/\/+$/, "");
  try {
    const u = new URL(text);
    if ((u.protocol === "https:" || LOCAL.test(text)) && !u.username && !u.password && !u.search && !u.hash) return text;
  } catch {
    // Not a URL.
  }
  return null;
}

/**
 * Where the relay is: the deployment's own `setupRelayUrl` (config.json, never the page's URL); else, for Arc
 * Testnet, the hosted keeper's tunnel as status/keeper.json names it (`relayUrl`).
 */
export function relayCandidate(configured: string | null, keeperRelayUrl: unknown, chainId: number): string | null {
  if (configured) return relayBase(configured);
  return chainId === ARC_TESTNET ? relayBase(keeperRelayUrl) : null;
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * GET <base>/setup/health within `timeoutMs` (3 s). The relay, if it says it is healthy and serves exactly this chain
 * and this factory; null otherwise (unreachable, slow, unhealthy, or another deployment's).
 */
export async function checkRelay(
  base: string,
  expect: { chainId: number; factory: string | null },
  { fetch: doFetch = globalThis.fetch, timeoutMs = 3_000 }: { fetch?: FetchLike; timeoutMs?: number } = {},
): Promise<Relay | null> {
  if (!expect.factory) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await doFetch(`${base}/setup/health`, { signal: controller.signal, cache: "no-store", headers: { accept: "application/json" } });
    if (!res.ok) return null;
    const health = (await res.json()) as RelayHealth | null;
    if (!health || health.ok !== true) return null;
    if (Number(health.chainId) !== expect.chainId) return null;
    if (typeof health.factory !== "string" || health.factory.toLowerCase() !== expect.factory.toLowerCase()) return null;
    return { url: base, health };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export type SetupRequest = {
  owner: Address;
  agent: Address;
  expiry: number | bigint;
  maxLeverage: number;
  maxMargin: bigint;
  deadline: number | bigint;
  signature: Hex;
};

export type SetupAnswer = {
  ok: true;
  owner: Address;
  agent: Address;
  account: Address | null;
  txHash?: Hex;
  /** The set-up had landed already (sent by someone else, or a retry); the key is approved. */
  alreadyDone?: boolean;
  agentGas?: string;
  practice?: { minted: string; txHash?: Hex; skipped?: string } | null;
};

/** A refusal or a failure of the relay. `message` is the app's own sentence for `code`, fit to show as it is. */
export class RelayError extends Error {
  readonly code: string;
  readonly status: number;
  readonly retryAfter: number | null;
  constructor(message: string, code: string, status: number, retryAfter: number | null = null) {
    super(message);
    this.name = "RelayError";
    this.code = code;
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

const SIGN_AGAIN = "Sign again: the app prepares a fresh approval.";
// The app's own words: a relay's free text is never shown, so a relay cannot put its own message in front of a trader.
const MESSAGES: Record<string, string> = {
  "signature-mismatch": `The signature does not match this wallet and these limits. ${SIGN_AGAIN}`,
  "invalid-signature": `The signature does not match this wallet and these limits. ${SIGN_AGAIN}`,
  "signature-expired": `That approval expired before it was sent. ${SIGN_AGAIN}`,
  "deadline-passed": `That approval expired before it was sent. ${SIGN_AGAIN}`,
  "deadline-too-far": `The approval's time limit was refused. ${SIGN_AGAIN}`,
  "already-used": `That approval was already used. ${SIGN_AGAIN}`,
  "invalid-policy": "The relay refused these limits (expiry, leverage or margin). Pick others and sign again.",
  "expiry-too-far": "A key can be approved for at most 31 days. Pick a shorter time and sign again.",
  "leverage-too-high": "That leverage is above what any market allows. Pick a lower one and sign again.",
  "agent-refused-gas": "The trading key could not take its gas. Try again.",
  "rate-ip": "Too many set-ups from this network for now.",
  "rate-owner": "This wallet has set up enough keys for today.",
  "budget-hour": "The free set-up has used its gas for this hour.",
  "budget-day": "The free set-up has used its gas for today.",
  "relayer-empty": "The free set-up is out of gas right now.",
  "rpc-unavailable": "The free set-up cannot reach the network right now. Try again in a minute.",
  "simulation-failed": "The set-up would fail on chain right now. Try again in a minute.",
  "send-failed": "The set-up could not be sent. Try again in a minute.",
  reverted: `The set-up was sent but did not go through. ${SIGN_AGAIN}`,
  origin: "The free set-up does not serve this site.",
  unreachable: "The free set-up did not answer. Try again, or set up with a transaction instead.",
};

/** "in 5 minutes", "in about 2 hours" */
function wait(seconds: number): string {
  if (seconds < 90) return "in a minute";
  if (seconds < 5_400) return `in ${Math.round(seconds / 60)} minutes`;
  return `in about ${Math.round(seconds / 3_600)} hours`;
}

/** The sentence for a relay refusal: known codes in the app's words, a retry time for limits. */
export function relayMessage(code: string, retryAfter: number | null = null): string {
  const base = MESSAGES[code] ?? "The free set-up did not go through. Try again in a minute, or set up with a transaction instead.";
  return retryAfter && retryAfter > 0 && /^(rate|budget)-/.test(code) ? `${base} Try again ${wait(retryAfter)}, or set up with a transaction instead.` : base;
}

/** POST <base>/setup. Resolves with the relay's answer; anything else throws a RelayError. */
export async function postSetup(
  base: string,
  request: SetupRequest,
  { fetch: doFetch = globalThis.fetch, timeoutMs = 90_000 }: { fetch?: FetchLike; timeoutMs?: number } = {},
): Promise<SetupAnswer> {
  const body = JSON.stringify({
    owner: request.owner,
    agent: request.agent,
    expiry: String(request.expiry),
    maxLeverage: request.maxLeverage,
    maxMargin: String(request.maxMargin),
    deadline: String(request.deadline),
    signature: request.signature,
  });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res: Response;
  try {
    res = await doFetch(`${base}/setup`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body, signal: controller.signal, cache: "no-store" });
  } catch {
    clearTimeout(timer);
    throw new RelayError(relayMessage("unreachable"), "unreachable", 0);
  }
  let json: Record<string, unknown> | null = null;
  try {
    json = (await res.json()) as Record<string, unknown>;
  } catch {
    json = null;
  } finally {
    clearTimeout(timer);
  }
  if (res.ok && json && json.ok === true) return json as unknown as SetupAnswer;
  const code = typeof json?.code === "string" && /^[a-z0-9-]{1,40}$/.test(json.code) ? json.code : `http-${res.status}`;
  const header = Number(res.headers.get("retry-after"));
  const retryAfter = Number.isFinite(header) && header > 0 ? header : typeof json?.retryAfter === "number" ? json.retryAfter : null;
  throw new RelayError(relayMessage(code, retryAfter), code, res.status, retryAfter);
}
