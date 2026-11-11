// Buying USDC with a card, Apple Pay or Google Pay inside the funds sheet (its Card tab), and the practice version of
// it on test deployments. Three providers behind one interface, chosen from the deployment's settings:
//
//   practice  any test deployment. "Paying" mints test collateral to the trader (into the instant-trading account
//             when one is active). No card, no personal data, nothing real.
//   session   Circle's Arc Onramp Kit or Transak, through the deployment's own small server (ops/onramp-session):
//             it creates the provider's single-use payment window with a secret key and returns its URL. USDC lands
//             on Arc, at the trader's address.
//   ramp      Ramp Network's hosted window with a publishable key (no server). USDC lands on Base; the app's CCTP
//             flow (lib/cctp.ts) then moves it to Arc.
//
// Events from a payment window are hints only. Arrival is decided by the balance on chain: a snapshot when the
// payment starts, then polling until it has risen by what the payment should deliver (assessArrival).
// Only type imports from the app, so test/onramp.test.mjs runs this file directly under Node.
import type { Address, Hex } from "viem";
import type { RuntimeConfig } from "./config";

export type OnrampProviderId = "practice" | "session" | "ramp";
/** Which service a session server talks to (it says so in its GET reply). */
export type SessionProviderKind = "transak" | "arc-onramp-kit";
/** The settings the card flow reads. */
export type OnrampConfig = Pick<RuntimeConfig, "chainId" | "collateralIsTest" | "onrampSessionUrl" | "rampHostApiKey">;

/** Arc's USDC: the native gas token behind a 6-decimal ERC-20 view, on mainnet and testnet. Real purchases land here. */
export const ARC_USDC: Address = "0x3600000000000000000000000000000000000000";
/** Arc mainnet. */
export const ARC_MAINNET_CHAIN_ID = 5042;
/** Base mainnet, where Ramp delivers USDC for the CCTP leg to Arc mainnet. */
export const BASE_MAINNET_CHAIN_ID = 8453;

// ─────────────────────────────── Amounts ───────────────────────────────

/** One dollar, or one USDC, in 6-decimal units. */
export const DOLLAR = 1_000_000n;
export const PRESETS: readonly bigint[] = [50n, 100n, 250n, 500n].map((n) => n * DOLLAR);
export const DEFAULT_AMOUNT = 100n * DOLLAR;

/** 250_000_000n -> "250.00", 1_234_567_890n -> "1,234.56" (cents, truncated). */
export function money(amount: bigint): string {
  const negative = amount < 0n;
  const abs = negative ? -amount : amount;
  const whole = (abs / DOLLAR).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const cents = ((abs % DOLLAR) / 10_000n).toString().padStart(2, "0");
  return `${negative ? "-" : ""}${whole}.${cents}`;
}

/** A dollar amount as typed ("250", "99.5", "$1,000.00") in 6-decimal units; null when it is not one. */
export function parseDollars(text: string): bigint | null {
  const t = text.trim().replace(/^\$\s*/, "");
  if (!/^(\d+|\d{1,3}(,\d{3})+)(\.\d{0,2})?$/.test(t) && !/^\.\d{1,2}$/.test(t)) return null;
  const [whole = "", cents = ""] = t.replace(/,/g, "").split(".");
  if (whole.length > 12) return null;
  return BigInt(whole || "0") * DOLLAR + BigInt(cents.padEnd(2, "0")) * 10_000n;
}

export type Limits = { min: bigint; max: bigint };
export type AmountCheck = { ok: true; amount: bigint } | { ok: false; error: string };

/** Checks a typed amount against a provider's limits. `practice` words it in practice dollars. */
export function checkAmount(text: string, limits: Limits, practice = false): AmountCheck {
  if (text.trim() === "") return { ok: false, error: "Enter an amount." };
  const amount = parseDollars(text);
  if (amount === null) return { ok: false, error: "Enter a dollar amount, such as 250 or 99.50." };
  const unit = (v: bigint) => (practice ? `${money(v)} practice dollars` : `$${money(v)}`);
  if (amount < limits.min) return { ok: false, error: `The least you can add here is ${unit(limits.min)}.` };
  if (amount > limits.max) return { ok: false, error: `The most you can add at once here is ${unit(limits.max)}.` };
  return { ok: true, amount };
}

// ─────────────────────────────── Arrival ───────────────────────────────

/** The most a provider can keep of a payment, as an upper bound: generous on purpose. */
export type FeeBound = { bps: number; fixed: bigint };
export const NO_FEE: FeeBound = { bps: 0, fixed: 0n };

/** The least a payment of `amount` delivers after the worst-case fee: the bar for "it arrived" when no event says so. */
export function arrivalFloor(amount: bigint, fee: FeeBound): bigint {
  const floor = (amount * BigInt(10_000 - fee.bps)) / 10_000n - fee.fixed;
  return floor > 0n ? floor : 1n;
}

export type Arrival = { arrived: boolean; received: bigint };

/**
 * Whether a deposit has arrived, from the balance alone. `received` is how far the balance rose above the snapshot
 * (never negative: on Arc gas comes out of the same USDC). It counts once it reaches `floor`, or, once the provider
 * said the payment went through (`paid`), as soon as anything arrived (the trader may have changed the amount in
 * the provider's window).
 */
export function assessArrival({ baseline, current, floor, paid = false }: { baseline: bigint; current: bigint; floor: bigint; paid?: boolean }): Arrival {
  const received = current > baseline ? current - baseline : 0n;
  return { arrived: received > 0n && (received >= floor || paid), received };
}

export type WatchResult = Arrival & { reason?: "timeout" | "stopped" };
export type Watch = { done: Promise<WatchResult>; stop: () => void };

/**
 * Polls `read` until the balance shows the deposit (assessArrival), `timeoutMs` passes or `stop()` is called.
 * A failed read (an RPC hiccup) is skipped, not fatal.
 */
export function watchArrival(options: {
  read: () => Promise<bigint>;
  baseline: bigint;
  floor: bigint;
  paid?: () => boolean;
  intervalMs?: number;
  timeoutMs?: number;
  onCheck?: (arrival: Arrival) => void;
}): Watch {
  const { read, baseline, floor, paid, intervalMs = 2_500, timeoutMs = 30 * 60_000, onCheck } = options;
  const started = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let finish: (result: WatchResult) => void = () => undefined;
  let over = false;
  let last = 0n;
  const done = new Promise<WatchResult>((resolve) => {
    finish = (result) => {
      if (over) return;
      over = true;
      if (timer !== undefined) clearTimeout(timer);
      resolve(result);
    };
  });
  const tick = async () => {
    if (over) return;
    try {
      const arrival = assessArrival({ baseline, current: await read(), floor, paid: paid?.() ?? false });
      if (over) return;
      last = arrival.received;
      onCheck?.(arrival);
      if (arrival.arrived) return finish(arrival);
    } catch {
      // Try again on the next tick.
    }
    if (Date.now() - started >= timeoutMs) return finish({ arrived: false, received: last, reason: "timeout" });
    timer = setTimeout(() => void tick(), intervalMs);
  };
  timer = setTimeout(() => void tick(), intervalMs);
  return { done, stop: () => finish({ arrived: false, received: last, reason: "stopped" }) };
}

// ─────────────────────────────── Providers ───────────────────────────────

/** Where Ramp delivers for a deployment on `chainId` (Base), or null where the card flow has no Ramp route. */
export function rampRoute(chainId: number): { baseChainId: number } | null {
  return chainId === ARC_MAINNET_CHAIN_ID ? { baseChainId: BASE_MAINNET_CHAIN_ID } : null;
}

/** Each provider says from the settings alone whether it can be offered. Absent settings hide it. */
export const PROVIDERS: Record<OnrampProviderId, { id: OnrampProviderId; available: (cfg: OnrampConfig) => boolean }> = {
  // Test collateral is free to mint, so any test deployment gets the practice version, and only that: real money
  // must never be asked for next to test funds.
  practice: { id: "practice", available: (cfg) => cfg.collateralIsTest },
  session: { id: "session", available: (cfg) => !cfg.collateralIsTest && cfg.onrampSessionUrl !== null },
  ramp: { id: "ramp", available: (cfg) => !cfg.collateralIsTest && cfg.rampHostApiKey !== null && rampRoute(cfg.chainId) !== null },
};

/** The providers this deployment offers, best first: straight to Arc before the detour through Base. */
export function availableProviders(cfg: OnrampConfig): OnrampProviderId[] {
  return (["practice", "session", "ramp"] as const).filter((id) => PROVIDERS[id].available(cfg));
}

/** What the card tab says before anyone pays. */
export type OnrampInfo = {
  id: OnrampProviderId;
  title: string;
  /** Who takes the payment. */
  processor: string;
  methods: string;
  feeNote: string;
  kycNote: string;
  payLabel: string;
  /** Where the USDC lands first. */
  network: "arc" | "base";
  limits: Limits;
  fee: FeeBound;
};

/** Live providers: 10% plus $2 is well above any fee they publish, so a real purchase is never missed. */
const LIVE_FEE_BOUND: FeeBound = { bps: 1_000, fixed: 2n * DOLLAR };
/** App-side limits per payment for live providers; their own windows may set lower ones (identity level, country). */
export const LIVE_LIMITS: Limits = { min: 10n * DOLLAR, max: 5_000n * DOLLAR };
export const PRACTICE_LIMITS: Limits = { min: 1n * DOLLAR, max: 10_000n * DOLLAR };

const NEVER_SEES = "Dry Powder never sees these details or your card.";

/**
 * The copy and limits for a provider. Fees and identity checks: Transak's fee page and KYC levels, Circle's Arc
 * Onramp terms, Ramp's KYC page (fee: a third-party summary), as gathered on 2026-11-11; docs/card-payments.md.
 */
export function describeProvider(id: OnrampProviderId, server: SessionInfo | null = null): OnrampInfo {
  if (id === "practice") {
    return {
      id,
      title: "Practice deposit (simulated)",
      processor: "Simulated",
      methods: "No card: nothing is charged",
      feeNote: "None. Practice dollars are free.",
      kycNote: "None. Nothing about you is asked or stored.",
      payLabel: "Add practice dollars",
      network: "arc",
      limits: PRACTICE_LIMITS,
      fee: NO_FEE,
    };
  }
  if (id === "ramp") {
    return {
      id,
      title: "Buy USDC with a card",
      processor: "Ramp Network",
      methods: "Card, Apple Pay or Google Pay",
      feeNote: "Ramp shows its fee before you pay (up to about 3.9% by card). Moving the USDC from Base to Arc then costs a small Circle fee and a little ETH on Base for gas.",
      kycNote: `Ramp asks for an ID document for every purchase in the US and EU. ${NEVER_SEES}`,
      payLabel: "Pay with card or Apple Pay",
      network: "base",
      limits: LIVE_LIMITS,
      fee: LIVE_FEE_BOUND,
    };
  }
  const limits = server ? { min: server.min, max: server.max } : LIVE_LIMITS;
  if (server?.provider === "arc-onramp-kit") {
    return {
      id,
      title: "Buy USDC with a card",
      processor: "Circle Arc Onramp (cards by Transak)",
      methods: "Debit card, Apple Pay or Google Pay (no credit cards)",
      feeNote: "Circle charges no fee. The card processor and your bank may add a fee or a spread; you see the total before you pay.",
      kycNote: `For adults in the US, the UK and supported EU countries. Circle's partners check your identity before your first payment. ${NEVER_SEES}`,
      payLabel: "Pay with card or Apple Pay",
      network: "arc",
      limits,
      fee: LIVE_FEE_BOUND,
    };
  }
  return {
    id,
    title: "Buy USDC with a card",
    processor: "Transak",
    methods: "Debit or credit card, Apple Pay or Google Pay",
    feeNote: "Transak charges 3.99% + $1 by card or Apple Pay and 3.99% by Google Pay, plus up to 2.5% in the exchange rate. You see the total before you pay.",
    kycNote: `Transak checks your identity before your first payment: name, date of birth, address and phone (and SSN in the US) up to $200; a photo ID and a selfie above that. ${NEVER_SEES}`,
    payLabel: "Pay with card or Apple Pay",
    network: "arc",
    limits,
    fee: LIVE_FEE_BOUND,
  };
}

/** One line for the practice version: what the same tab does in Live mode. */
export const LIVE_MODE_LINE =
  "In Live mode, this tab takes a debit card, Apple Pay or Google Pay through a licensed provider, and real USDC arrives at your address on Arc.";

// ─────────────────────────────── Payment windows ───────────────────────────────

/** What a payment window said, as far as the card flow cares. */
export type OnrampHint = "opened" | "order-created" | "payment-made" | "failed" | "cancelled" | "closed";

/**
 * Transak's window events (`event_id` in the posted data; docs.transak.com, web iframe and JS SDK pages).
 * TRANSAK_ORDER_SUCCESSFUL means the trader marked the payment as made, not that USDC was delivered.
 */
const TRANSAK_EVENTS: Record<string, OnrampHint> = {
  TRANSAK_WIDGET_INITIALISED: "opened",
  TRANSAK_WIDGET_OPEN: "opened",
  TRANSAK_ORDER_CREATED: "order-created",
  TRANSAK_ORDER_SUCCESSFUL: "payment-made",
  TRANSAK_ORDER_FAILED: "failed",
  TRANSAK_ORDER_CANCELLED: "cancelled",
  TRANSAK_WIDGET_CLOSE: "closed",
  TRANSAK_WIDGET_CLOSE_REQUEST: "closed",
};

/**
 * The hint in a message a payment window posted, or null. Reads Transak's events; the Arc Onramp Kit's own event
 * names were not documented where they could be read, so its window counts only if it posts Transak's (cards go
 * through Transak there too). Anything else is ignored: the balance decides.
 */
export function readWidgetMessage(data: unknown): OnrampHint | null {
  let value = data;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== "object") return null;
  const id = (value as { event_id?: unknown }).event_id;
  return typeof id === "string" ? (TRANSAK_EVENTS[id] ?? null) : null;
}

/** Hosts a provider's payment window may live on. A session server that answers with anything else is refused. */
export const WIDGET_HOSTS: Record<SessionProviderKind, readonly string[]> = {
  transak: ["transak.com"],
  // The Kit's window host is not confirmed (docs.arc.io/app-kit/onramp could not be read): Transak's, Circle's or
  // Arc's. Add the real one here if it differs.
  "arc-onramp-kit": ["transak.com", "circle.com", "arc.io"],
};

const LOCAL_URL = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i;
const hostIn = (host: string, list: readonly string[]) => list.some((h) => host === h || host.endsWith(`.${h}`));

/** The session server's URL as configured: https, or http on this machine (local testing). Null otherwise. */
export function sessionServerUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.trim() === "") return null;
  const text = raw.trim();
  try {
    const u = new URL(text);
    if (u.protocol === "https:" || LOCAL_URL.test(text)) return text;
  } catch {
    // Not a URL.
  }
  return null;
}

export type SessionInfo = { provider: SessionProviderKind; min: bigint; max: bigint };

const dollarsField = (v: unknown): bigint | null => (typeof v === "number" && Number.isFinite(v) ? parseDollars(v.toFixed(2)) : typeof v === "string" ? parseDollars(v) : null);

/** The session server's GET reply: which service it uses and its limits in dollars (clamped to the app's). */
export function readSessionInfo(json: unknown): SessionInfo | null {
  if (!json || typeof json !== "object") return null;
  const r = json as Record<string, unknown>;
  if (r.provider !== "transak" && r.provider !== "arc-onramp-kit") return null;
  const min = dollarsField(r.minAmount) ?? LIVE_LIMITS.min;
  const max = dollarsField(r.maxAmount) ?? LIVE_LIMITS.max;
  const lo = min > LIVE_LIMITS.min ? min : LIVE_LIMITS.min;
  const hi = max < LIVE_LIMITS.max ? max : LIVE_LIMITS.max;
  return { provider: r.provider, min: lo, max: hi >= lo ? hi : lo };
}

export type OnrampWidget = { url: string; origin: string; mode: "iframe" | "popup"; provider: string };

/** The session server's POST reply: a payment window on one of the provider's hosts, or a reason to refuse it. */
export function readSessionReply(json: unknown, sessionUrl: string, kind: SessionProviderKind): { ok: true; url: string; origin: string } | { ok: false; error: string } {
  const r = (json && typeof json === "object" ? json : {}) as Record<string, unknown>;
  if (typeof r.error === "string" && r.error.trim() !== "") return { ok: false, error: r.error.trim().slice(0, 200) };
  if (typeof r.widgetUrl !== "string") return { ok: false, error: "The payment server sent no payment window." };
  let u: URL;
  try {
    u = new URL(r.widgetUrl);
  } catch {
    return { ok: false, error: "The payment server sent a malformed payment window address." };
  }
  // A local session server (testing on this machine) may point at a local page; a real one only at the provider.
  const local = LOCAL_URL.test(sessionUrl) && LOCAL_URL.test(r.widgetUrl);
  if (!local && (u.protocol !== "https:" || !hostIn(u.hostname, WIDGET_HOSTS[kind]))) {
    return { ok: false, error: `The payment server pointed at ${u.hostname}, which is not ${kind === "transak" ? "Transak" : "the Arc Onramp"}. Nothing was opened.` };
  }
  return { ok: true, url: u.toString(), origin: u.origin };
}

export class OnrampError extends Error {}

async function readJson(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

/** GET {sessionUrl}: which service the server uses and its limits. Doubles as the check that it is up. */
export async function fetchSessionInfo(sessionUrl: string, fetchImpl: typeof fetch = fetch): Promise<SessionInfo> {
  let res: Response;
  try {
    res = await fetchImpl(sessionUrl, { method: "GET", headers: { accept: "application/json" }, cache: "no-store" });
  } catch {
    throw new OnrampError("The payment server could not be reached. Try again later.");
  }
  const info = res.ok ? readSessionInfo(await readJson(res)) : null;
  if (!info) throw new OnrampError(`The payment server is not answering properly (HTTP ${res.status}). Try again later.`);
  return info;
}

/** POST {sessionUrl}: a new single-use payment window for `amount` dollars of USDC to `address` on Arc. */
export async function createSession(sessionUrl: string, kind: SessionProviderKind, request: { address: Address; amount: bigint }, fetchImpl: typeof fetch = fetch): Promise<{ url: string; origin: string }> {
  let res: Response;
  try {
    res = await fetchImpl(sessionUrl, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ address: request.address, amount: money(request.amount).replace(/,/g, ""), currency: "USD" }),
      cache: "no-store",
    });
  } catch {
    throw new OnrampError("The payment server could not be reached. Try again later.");
  }
  const reply = readSessionReply(await readJson(res), sessionUrl, kind);
  if (!reply.ok) throw new OnrampError(res.status === 429 ? "Too many payment windows from this connection. Wait a few minutes and try again." : reply.error);
  if (!res.ok) throw new OnrampError(`The payment server refused (HTTP ${res.status}).`);
  return reply;
}

/**
 * Ramp's hosted payment window for `amount` dollars of USDC on Base to `address`.
 * NOT CONFIRMED against Ramp's current docs: the parameter names (hostApiKey, hostAppName, hostLogoUrl,
 * userAddress, enabledCryptoAssets, defaultAsset, fiatCurrency, fiatValue, finalUrl) and the BASE_USDC asset code
 * come from docs.rampnetwork.com/configuration as summarised on 2026-11-11. Check them before enabling Ramp.
 */
export function rampWidgetUrl(options: { hostApiKey: string; address: Address; amount: bigint; appName: string; logoUrl: string; finalUrl?: string; base?: string }): string {
  const u = new URL(options.base ?? "https://app.ramp.network/");
  const params: Record<string, string> = {
    hostApiKey: options.hostApiKey,
    hostAppName: options.appName,
    hostLogoUrl: options.logoUrl,
    userAddress: options.address,
    enabledCryptoAssets: "BASE_USDC",
    defaultAsset: "BASE_USDC",
    fiatCurrency: "USD",
    fiatValue: money(options.amount).replace(/,/g, ""),
  };
  if (options.finalUrl) params.finalUrl = options.finalUrl;
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  return u.toString();
}

// ─────────────────────────────── Runs ───────────────────────────────

export type OnrampEvent =
  /** "Waiting for your payment", with the balance the deposit is measured from. */
  | { type: "waiting"; baseline: bigint }
  | { type: "widget"; widget: OnrampWidget }
  | { type: "hint"; hint: OnrampHint }
  /** The practice mint's transaction. */
  | { type: "tx"; hash: Hex }
  /** The balance rose, by less than the payment should deliver. */
  | { type: "received"; received: bigint }
  // The last event of a run is one of these four.
  | { type: "arrived"; received: bigint; network: "arc" | "base" }
  | { type: "failed"; message: string; error?: unknown }
  | { type: "cancelled" }
  | { type: "stopped" };

export type FinalEvent = Extract<OnrampEvent, { type: "arrived" | "failed" | "cancelled" | "stopped" }>;

/** A payment in progress. */
export type OnrampRun = {
  readonly provider: OnrampProviderId;
  /** Listens to the run; events that already happened are replayed first. */
  on: (listener: (event: OnrampEvent) => void) => () => void;
  /** A message posted by the payment window (the caller checks it came from that window). Returns its hint. */
  message: (event: { origin: string; data: unknown }) => OnrampHint | null;
  /** Ends the run: stops watching and closes a window it opened. */
  stop: () => void;
  readonly done: Promise<FinalEvent>;
};

export type OnrampRequest = { address: Address; amount: bigint };

/** What every run needs: the balance the deposit is measured on, and how patiently to watch it. */
export type RunDeps = {
  readBalance: () => Promise<bigint>;
  intervalMs?: number;
  timeoutMs?: number;
};

/** A window the run may close and watch for closing (window.open's result). */
export type PopupLike = { closed: boolean; close: () => void; location: { href: string } };

function createRun(provider: OnrampProviderId) {
  const history: OnrampEvent[] = [];
  const listeners = new Set<(event: OnrampEvent) => void>();
  const cleanups: (() => void)[] = [];
  let over = false;
  let settle: (event: FinalEvent) => void = () => undefined;
  const done = new Promise<FinalEvent>((resolve) => {
    settle = resolve;
  });
  const emit = (event: OnrampEvent) => {
    if (over) return;
    history.push(event);
    for (const listener of [...listeners]) listener(event);
  };
  const finish = (event: FinalEvent) => {
    if (over) return;
    emit(event);
    over = true;
    for (const fn of cleanups.splice(0)) {
      try {
        fn();
      } catch {
        // Best effort.
      }
    }
    settle(event);
  };
  let onMessage: (event: { origin: string; data: unknown }) => OnrampHint | null = () => null;
  const run: OnrampRun = {
    provider,
    on: (listener) => {
      for (const event of history) listener(event);
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    message: (event) => (over ? null : onMessage(event)),
    stop: () => finish({ type: "stopped" }),
    done,
  };
  return {
    run,
    emit,
    finish,
    isOver: () => over,
    onCleanup: (fn: () => void) => (over ? fn() : void cleanups.push(fn)),
    setMessageHandler: (fn: typeof onMessage) => {
      onMessage = fn;
    },
  };
}

const errorText = (error: unknown) => (error instanceof Error && error.message ? error.message : "Something went wrong.");

/** Watches the balance and ends the run when the deposit shows (or when patience runs out). */
async function watchUntilArrived(
  r: ReturnType<typeof createRun>,
  deps: RunDeps,
  baseline: bigint,
  floor: bigint,
  network: "arc" | "base",
  paid: () => boolean,
  timeoutText: string,
): Promise<void> {
  let seen = 0n;
  const watch = watchArrival({
    read: deps.readBalance,
    baseline,
    floor,
    paid,
    intervalMs: deps.intervalMs,
    timeoutMs: deps.timeoutMs,
    onCheck: (a) => {
      if (!a.arrived && a.received > 0n && a.received !== seen) r.emit({ type: "received", received: a.received });
      seen = a.received;
    },
  });
  r.onCleanup(watch.stop);
  const result = await watch.done;
  if (result.arrived) r.finish({ type: "arrived", received: result.received, network });
  else if (result.reason === "timeout") r.finish({ type: "failed", message: timeoutText });
}

/**
 * The practice deposit: snapshots the balance, mints `amount` of test collateral to the trader through `mint`
 * (the app's helpers: from the wallet, or by the instant-trading key into its account), then waits for it the
 * same way a real purchase is waited for.
 */
export function startPractice(request: OnrampRequest, deps: RunDeps & { mint: (amount: bigint) => Promise<Hex | null> }): OnrampRun {
  const r = createRun("practice");
  void (async () => {
    let baseline: bigint;
    try {
      baseline = await deps.readBalance();
    } catch (error) {
      return r.finish({ type: "failed", message: "Could not read your balance. Check your connection and try again.", error });
    }
    r.emit({ type: "waiting", baseline });
    let paid = false;
    const watching = watchUntilArrived(r, { ...deps, timeoutMs: deps.timeoutMs ?? 120_000 }, baseline, arrivalFloor(request.amount, NO_FEE), "arc", () => paid, "The practice dollars have not shown up yet. Check your balance in a minute, or try again.");
    try {
      const hash = await deps.mint(request.amount);
      if (hash) r.emit({ type: "tx", hash });
      paid = true;
      r.emit({ type: "hint", hint: "payment-made" });
    } catch (error) {
      return r.finish({ type: "failed", message: errorText(error), error });
    }
    await watching;
  })();
  return r.run;
}

/**
 * A live purchase through the deployment's session server: snapshots the trader's USDC on Arc, asks the server for
 * a payment window, shows it (an iframe in the sheet, or `popup` when the trader asked for a separate window), reads
 * its events as hints and waits for the USDC on chain.
 */
export function startSession(
  request: OnrampRequest,
  deps: RunDeps & { sessionUrl: string; kind: SessionProviderKind; fetch?: typeof fetch; popup?: PopupLike | null; popupPollMs?: number },
): OnrampRun {
  const r = createRun("session");
  const popup = deps.popup ?? null;
  if (popup) r.onCleanup(() => popup.close());
  void (async () => {
    let baseline: bigint;
    try {
      baseline = await deps.readBalance();
    } catch (error) {
      return r.finish({ type: "failed", message: "Could not read your USDC balance on Arc. Check your connection and try again.", error });
    }
    let widget: { url: string; origin: string };
    try {
      widget = await createSession(deps.sessionUrl, deps.kind, request, deps.fetch);
    } catch (error) {
      return r.finish({ type: "failed", message: errorText(error), error });
    }
    if (r.isOver()) return;
    let paid = false;
    r.setMessageHandler(({ origin, data }) => {
      if (origin !== widget.origin) return null;
      const hint = readWidgetMessage(data);
      if (!hint) return null;
      r.emit({ type: "hint", hint });
      if (hint === "payment-made") paid = true;
      if (hint === "failed") r.finish({ type: "failed", message: "The payment did not go through in the provider's window. You can try again, or try another card." });
      if (hint === "cancelled") r.finish({ type: "cancelled" });
      return hint;
    });
    if (popup) {
      popup.location.href = widget.url;
      const timer = setInterval(() => {
        if (popup.closed) {
          clearInterval(timer);
          r.emit({ type: "hint", hint: "closed" });
        }
      }, deps.popupPollMs ?? 1_000);
      r.onCleanup(() => clearInterval(timer));
    }
    r.emit({ type: "widget", widget: { ...widget, mode: popup ? "popup" : "iframe", provider: deps.kind === "transak" ? "Transak" : "Arc Onramp" } });
    r.emit({ type: "waiting", baseline });
    await watchUntilArrived(r, deps, baseline, arrivalFloor(request.amount, LIVE_FEE_BOUND), "arc", () => paid, "No USDC has arrived after 30 minutes. If you paid, the provider emails you about the order; it is delivered to your address on Arc.");
  })();
  return r.run;
}

/**
 * The first leg through Ramp: opens Ramp's window right away (this must run inside the click, or the browser blocks
 * the popup), snapshots the USDC on Base and waits for it there. The caller then moves it to Arc with CCTP.
 */
export function startRamp(
  request: OnrampRequest,
  deps: RunDeps & { hostApiKey: string; appName: string; logoUrl: string; open: (url: string) => PopupLike | null; popupPollMs?: number },
): OnrampRun {
  const r = createRun("ramp");
  const url = rampWidgetUrl({ hostApiKey: deps.hostApiKey, address: request.address, amount: request.amount, appName: deps.appName, logoUrl: deps.logoUrl });
  const popup = deps.open(url);
  if (!popup) {
    r.finish({ type: "failed", message: "The browser blocked Ramp's window. Allow pop-ups for this site and try again." });
    return r.run;
  }
  const timer = setInterval(() => {
    if (popup.closed) {
      clearInterval(timer);
      r.emit({ type: "hint", hint: "closed" });
    }
  }, deps.popupPollMs ?? 1_000);
  r.onCleanup(() => clearInterval(timer));
  r.emit({ type: "widget", widget: { url, origin: new URL(url).origin, mode: "popup", provider: "Ramp" } });
  void (async () => {
    let baseline: bigint;
    try {
      baseline = await deps.readBalance();
    } catch (error) {
      return r.finish({ type: "failed", message: "Could not read your USDC balance on Base. Check your connection and try again.", error });
    }
    r.emit({ type: "waiting", baseline });
    await watchUntilArrived(r, deps, baseline, arrivalFloor(request.amount, LIVE_FEE_BOUND), "base", () => false, "No USDC has arrived on Base after 30 minutes. If you paid, Ramp emails you about the order.");
  })();
  return r.run;
}

/** A purchase that was still on its way when the tab closed or the page reloaded, kept so the tab can keep watching. */
export type PendingPurchase = {
  provider: OnrampProviderId;
  network: "arc" | "base";
  chainId: number;
  /** Whose balance, and of which token, the deposit lands in. */
  address: Address;
  token: Address;
  amount: string;
  baseline: string;
  startedAt: number;
};

/** How long a pending purchase is watched for after it started. */
export const PENDING_PATIENCE_MS = 30 * 60_000;

const isAddressText = (v: unknown): v is Address => typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v);
const isUnits = (v: unknown): v is string => typeof v === "string" && /^\d{1,30}$/.test(v);

/** A stored pending purchase, or null when it is malformed or older than PENDING_PATIENCE_MS. */
export function revivePending(stored: unknown, now: number): PendingPurchase | null {
  if (!stored || typeof stored !== "object") return null;
  const p = stored as Record<string, unknown>;
  if (p.provider !== "session" && p.provider !== "ramp") return null;
  if (p.network !== "arc" && p.network !== "base") return null;
  if (!Number.isSafeInteger(p.chainId) || !isAddressText(p.address) || !isAddressText(p.token)) return null;
  if (!isUnits(p.amount) || !isUnits(p.baseline) || typeof p.startedAt !== "number" || now - p.startedAt > PENDING_PATIENCE_MS || p.startedAt > now + 60_000) return null;
  return { provider: p.provider, network: p.network, chainId: p.chainId as number, address: p.address, token: p.token, amount: p.amount, baseline: p.baseline, startedAt: p.startedAt };
}

/** Picks a pending purchase back up: no window any more, only the watch, for whatever patience is left. */
export function resumePending(pending: PendingPurchase, deps: RunDeps & { now?: number }): OnrampRun {
  const r = createRun(pending.provider);
  r.emit({ type: "waiting", baseline: BigInt(pending.baseline) });
  const left = PENDING_PATIENCE_MS - ((deps.now ?? Date.now()) - pending.startedAt);
  void watchUntilArrived(
    r,
    { ...deps, timeoutMs: Math.max(1, Math.min(deps.timeoutMs ?? left, left)) },
    BigInt(pending.baseline),
    arrivalFloor(BigInt(pending.amount), LIVE_FEE_BOUND),
    pending.network,
    () => false,
    "No USDC has arrived after 30 minutes. If you paid, the provider emails you about the order.",
  );
  return r.run;
}
