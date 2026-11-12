// The one-signature set-up relay (docs/sign-to-trade.md). A new trader signs one message with personal_sign, on
// whatever network the wallet is on and with no gas; this relay checks it and sends
// AgentAccountFactory.createAccountWithAgentBySig, paying the gas and forwarding AGENT_GAS to the new trading key.
// On a practice deployment (test collateral) it then mints the practice dollars into the account, once per owner.
//
//   POST    /setup          { owner, agent, expiry, maxLeverage, maxMargin, deadline, signature }
//                           -> { ok, owner, agent, account, txHash, agentGas, practice } (or { ok: false, code, error })
//   GET     /setup/health   { ok, chainId, factory, relayer, balance, agentGas, practiceDollars, limits }
//   OPTIONS /setup[/health] CORS preflight: the app's origin only
//
// The request handler (createSetupRelay) is Web-standard, Request -> Response, and takes the chain as an argument
// (makeRelayChain), so the same code runs inside the keeper (mountSetupRelay, on its PORT server), as a Cloudflare
// Worker and under plain Node (ops/setup-relay). Rate limits, the gas budget and "minted once" live in memory: a
// restart forgets them, which on a testnet is fine. Signatures are never logged; owners, accounts and hashes are.
// The message a signature is checked against is the factory's own (AgentAccountFactory.setupMessage, read with
// eth_call): this file has no copy of its text, so it always checks what the factory checks. The app and the SDK
// build the same message with agentSetupMessage (frontend/src/lib/agent-setup.ts, sdk/src/agent-setup.ts).
// No node: imports at the top, so a Worker bundle can take this file as it is.
import {
  createPublicClient,
  createWalletClient,
  defineChain,
  fallback,
  formatEther,
  formatUnits,
  getAddress,
  http,
  isAddress,
  parseEther,
  parseEventLogs,
  parseUnits,
  recoverMessageAddress,
  toFunctionSelector,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { agentAccountAbi, agentAccountFactoryAbi, engineLensAbi, testUSDCAbi } from "./abi.mjs";

// ───────────────────────────── Input checks (pure) ─────────────────────────────

const ZERO = "0x0000000000000000000000000000000000000000";
const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const GWEI = 1_000_000_000n;
export const MAX_BODY_BYTES = 2_048;
/** Gas a set-up that creates the account takes with headroom (measured: about 1.77M), for budgets and health. */
const NEW_ACCOUNT_GAS = 2_300_000n;
const MINT_GAS = 90_000n;
const TRANSFER_GAS = 21_000n;
/** TestUSDC.MAX_MINT */
const MAX_MINT = 1_000_000_000_000n;

const addressOf = (raw) => (typeof raw === "string" && isAddress(raw.trim(), { strict: false }) ? getAddress(raw.trim()) : null);

/** A JSON number (a safe integer) or a decimal string as an unsigned integer of `bits` bits, or null. */
function uintOf(raw, bits) {
  let v;
  if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw) || raw < 0) return null;
    v = BigInt(raw);
  } else if (typeof raw === "string" && /^(0|[1-9][0-9]{0,77})$/.test(raw.trim())) {
    v = BigInt(raw.trim());
  } else return null;
  return v >> BigInt(bits) === 0n ? v : null;
}

/**
 * The 65 bytes the factory's ECDSA check takes: v 0/1 becomes 27/28 and a high s is folded into the low half (the
 * same signature, which OpenZeppelin's ECDSA accepts). Null for anything else.
 */
export function normalizeSignature(raw) {
  if (typeof raw !== "string" || !/^0x[0-9a-fA-F]{130}$/.test(raw.trim())) return null;
  const hex = raw.trim().toLowerCase();
  const r = BigInt(`0x${hex.slice(2, 66)}`);
  let s = BigInt(`0x${hex.slice(66, 130)}`);
  let v = Number.parseInt(hex.slice(130, 132), 16);
  if (v === 0 || v === 1) v += 27;
  if (v !== 27 && v !== 28) return null;
  if (r === 0n || r >= SECP256K1_N || s === 0n || s >= SECP256K1_N) return null;
  if (s > SECP256K1_N / 2n) {
    s = SECP256K1_N - s;
    v = v === 27 ? 28 : 27;
  }
  return `0x${r.toString(16).padStart(64, "0")}${s.toString(16).padStart(64, "0")}${v.toString(16)}`;
}

/**
 * Checks a POST /setup body. `limits`: { nowSeconds, venueMaxLeverage (null: unknown), maxDeadlineSeconds,
 * maxExpirySeconds }. Returns { ok: true, setup } or { ok: false, status, code, error, field? }.
 */
export function parseSetup(body, limits) {
  const bad = (code, error, field) => ({ ok: false, status: 400, code, error, ...(field ? { field } : {}) });
  if (!body || typeof body !== "object" || Array.isArray(body)) return bad("bad-request", "Send a JSON object.");
  const owner = addressOf(body.owner);
  if (!owner) return bad("bad-field", "owner is not an address.", "owner");
  const agent = addressOf(body.agent);
  if (!agent) return bad("bad-field", "agent is not an address.", "agent");
  const expiry = uintOf(body.expiry, 64);
  if (expiry === null) return bad("bad-field", "expiry must be a Unix time in seconds.", "expiry");
  const maxLeverage = uintOf(body.maxLeverage, 16);
  if (maxLeverage === null) return bad("bad-field", "maxLeverage must be a whole number.", "maxLeverage");
  const maxMargin = uintOf(body.maxMargin, 128);
  if (maxMargin === null) return bad("bad-field", "maxMargin must be a whole number of 6-decimal units.", "maxMargin");
  const deadline = uintOf(body.deadline, 256);
  if (deadline === null) return bad("bad-field", "deadline must be a Unix time in seconds.", "deadline");
  const signature = normalizeSignature(body.signature);
  if (!signature) return bad("bad-signature", "signature must be 65 bytes (r, s, v).", "signature");

  if (owner === ZERO || agent === ZERO) return bad("invalid-policy", "Neither the wallet nor the key may be the zero address.");
  if (owner === agent) return bad("invalid-policy", "The trading key cannot be the wallet itself.");
  const now = BigInt(limits.nowSeconds);
  if (deadline < now) return bad("deadline-passed", "This approval has expired. Sign a new one.", "deadline");
  if (deadline > now + BigInt(limits.maxDeadlineSeconds)) {
    return bad("deadline-too-far", `An approval must be used within ${Math.round(limits.maxDeadlineSeconds / 60)} minutes of signing.`, "deadline");
  }
  if (expiry <= now) return bad("invalid-policy", "The key's expiry is in the past.", "expiry");
  if (expiry > now + BigInt(limits.maxExpirySeconds)) {
    return bad("expiry-too-far", `A key may be approved for at most ${Math.round(limits.maxExpirySeconds / 86_400)} days.`, "expiry");
  }
  if (maxLeverage === 0n) return bad("invalid-policy", "maxLeverage must be at least 1.", "maxLeverage");
  if (limits.venueMaxLeverage && maxLeverage > BigInt(limits.venueMaxLeverage)) {
    return bad("leverage-too-high", `maxLeverage is above the largest any market allows (${limits.venueMaxLeverage}x).`, "maxLeverage");
  }
  if (maxMargin === 0n) return bad("invalid-policy", "maxMargin must be above 0.", "maxMargin");
  return { ok: true, setup: { owner, agent, expiry, maxLeverage: Number(maxLeverage), maxMargin, deadline, signature } };
}

// ───────────────────────────── Settings ─────────────────────────────

const truthy = (v) => /^(1|true|yes|on)$/i.test(String(v ?? "").trim());
const intOr = (raw, d) => {
  const n = Number(raw);
  return raw !== undefined && raw !== "" && Number.isSafeInteger(n) && n >= 0 ? n : d;
};
const numberOr = (raw, d) => {
  const n = Number(raw);
  return raw !== undefined && raw !== "" && Number.isFinite(n) && n >= 0 ? n : d;
};
/** Native USDC (18 decimals) from a decimal string such as "0.05". */
const nativeOr = (raw, d) => {
  const text = String(raw ?? "").trim();
  return parseEther(/^\d{1,9}(\.\d{1,18})?$/.test(text) ? text : d);
};
const originOf = (url) => {
  try {
    return url ? [new URL(url).origin] : [];
  } catch {
    return [];
  }
};

/**
 * The relay's settings from the environment and the deployment file (deployments/arc-testnet.json; env names win).
 * AGENT_GAS defaults to 0.03 on practice: the keeper's gas sponsor (sponsor.mjs) tops up keys whose account holds
 * collateral, and a practice account holds the practice dollars from the start. A deployment whose collateral is not
 * "test" is live: no practice minting, and AGENT_GAS defaults to 0 (the sponsor funds keys once collateral arrives).
 */
export function readRelaySettings(env = {}, deployment = {}) {
  const collateral = String(env.COLLATERAL || deployment.collateral || "usdc").toLowerCase();
  const practice = collateral === "test";
  const dollars = practice ? numberOr(env.PRACTICE_DOLLARS, 10_000) : 0;
  const practiceDollars = (() => {
    const units = parseUnits(String(Math.floor(dollars)), 6);
    return units > MAX_MINT ? MAX_MINT : units;
  })();
  return {
    chainId: intOr(env.CHAIN_ID, Number(deployment.chainId) || 5_042_002),
    factory: addressOf(env.AGENT_FACTORY_ADDRESS || deployment.agentFactory),
    usdc: addressOf(env.USDC_ADDRESS || deployment.usdc),
    lens: addressOf(env.ENGINE_LENS_ADDRESS || deployment.lens),
    collateral,
    practice,
    agentGas: nativeOr(env.AGENT_GAS, practice ? "0.03" : "0"),
    practiceDollars,
    origins: new Set([
      ...String(env.ALLOWED_ORIGINS ?? "")
        .split(",")
        .map((o) => o.trim().replace(/\/+$/, ""))
        .filter(Boolean),
      ...originOf(env.APP_URL || deployment.appUrl),
    ]),
    dev: truthy(env.DEV),
    trustProxy: trustedHops(env.TRUST_PROXY),
    perIpPerHour: intOr(env.RELAY_PER_IP_HOUR, 5),
    perOwnerPerDay: intOr(env.RELAY_PER_OWNER_DAY, 3),
    gasPerHour: nativeOr(env.RELAY_GAS_HOUR_USDC, "2"),
    gasPerDay: nativeOr(env.RELAY_GAS_DAY_USDC, "20"),
    maxDeadlineSeconds: 15 * 60,
    maxExpirySeconds: 31 * 86_400,
    // When the lens cannot be read: the top Turbo band (5000x; the engine's MAX_LEVERAGE is 10,000).
    fallbackMaxLeverage: intOr(env.RELAY_MAX_LEVERAGE, 5_000),
    minFeeGwei: numberOr(env.MIN_FEE_GWEI, 20),
    tipGwei: numberOr(env.PRIORITY_FEE_GWEI, 1),
    receiptTimeoutMs: intOr(env.RELAY_RECEIPT_TIMEOUT_MS, 60_000),
  };
}

/** Browsers may use the relay only from the app's origin (and, with DEV, from any http://localhost or 127.0.0.1 port). */
export function originAllowed(settings, origin) {
  if (!origin) return false;
  if (settings.origins.has(origin)) return true;
  if (!settings.dev) return false;
  try {
    const u = new URL(origin);
    return u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname) && u.origin === origin;
  } catch {
    return false;
  }
}

/** TRUST_PROXY as a count of proxies in front: "1"/"true" one, a number that many, anything else none. */
export function trustedHops(raw) {
  const text = String(raw ?? "").trim().toLowerCase();
  if (/^(true|yes|on)$/.test(text)) return 1;
  const n = Number(text);
  return Number.isSafeInteger(n) && n > 0 ? Math.min(n, 10) : 0;
}

/**
 * The client's IP on a plain HTTP host (the keeper's port, ops/setup-relay/server.mjs). Without trusted proxies, the
 * socket's peer. Behind `trustedHops` proxies that each append the address they saw to X-Forwarded-For, the entry that
 * many from the right: the entries to its left are whatever the client sent. CF-Connecting-IP is not read here, since
 * a client can send it too; only the Worker entry, where Cloudflare sets it, uses it.
 */
export function clientIpOf(headers, remote = "", trustedProxyHops = 0) {
  const hopsTrusted = typeof trustedProxyHops === "boolean" ? (trustedProxyHops ? 1 : 0) : Number(trustedProxyHops) || 0;
  const v = typeof headers?.get === "function" ? headers.get("x-forwarded-for") : headers?.["x-forwarded-for"];
  const hops = (Array.isArray(v) ? v.join(",") : String(v ?? ""))
    .split(",")
    .map((h) => h.trim())
    .filter(Boolean);
  const ip = hopsTrusted > 0 && hops.length >= hopsTrusted ? hops[hops.length - hopsTrusted] : remote || "";
  return ip.startsWith("::ffff:") ? ip.slice(7) : ip;
}

/**
 * The per-IP limit counts an IPv6 address by its /64, the block one subscriber gets, so cycling through addresses in
 * it does not reset the limit. IPv4 as it is.
 */
export function ipKey(ip) {
  const text = String(ip ?? "").trim().toLowerCase().replace(/%.*$/, "");
  if (!text.includes(":")) return text || "unknown";
  const [head, tail = ""] = text.split("::");
  const front = head ? head.split(":") : [];
  const back = text.includes("::") && tail ? tail.split(":") : [];
  const groups = text.includes("::") ? [...front, ...Array(Math.max(0, 8 - front.length - back.length)).fill("0"), ...back] : front;
  return `${groups
    .slice(0, 4)
    .map((g) => g.replace(/^0+(?=.)/, ""))
    .join(":")}::/64`;
}

// ───────────────────────────── Limits ─────────────────────────────

/** A fixed-window counter per key, in memory. `peek` checks, `take` counts. */
export function windowLimiter(limit, windowMs, now = Date.now) {
  const hits = new Map();
  const entry = (key) => {
    const t = now();
    let e = hits.get(key);
    if (!e || e.resetAt <= t) {
      e = { count: 0, resetAt: t + windowMs };
      hits.set(key, e);
    }
    return e;
  };
  const verdict = (e) => (e.count < limit ? { ok: true, retryAfter: 0 } : { ok: false, retryAfter: Math.max(1, Math.ceil((e.resetAt - now()) / 1_000)) });
  return {
    async peek(key) {
      return verdict(entry(key));
    },
    async take(key) {
      if (hits.size > 10_000) for (const [k, v] of hits) if (v.resetAt <= now()) hits.delete(k);
      const e = entry(key);
      const v = verdict(e);
      if (v.ok) e.count += 1;
      return v;
    },
  };
}

/** Native gas the relay may spend per clock hour and per UTC day (gas fees plus what it forwards to keys). */
export function gasBudget(perHour, perDay, now = Date.now) {
  let hour = { start: -1, spent: 0n };
  let day = { key: "", spent: 0n };
  const roll = () => {
    const t = now();
    const start = t - (t % HOUR);
    if (start !== hour.start) hour = { start, spent: 0n };
    const key = new Date(t).toISOString().slice(0, 10);
    if (key !== day.key) day = { key, spent: 0n };
    return t;
  };
  return {
    room(cost) {
      const t = roll();
      if (hour.spent + cost > perHour) return { ok: false, code: "budget-hour", retryAfter: Math.max(1, Math.ceil((hour.start + HOUR - t) / 1_000)) };
      if (day.spent + cost > perDay) return { ok: false, code: "budget-day", retryAfter: Math.max(1, Math.ceil((DAY - (t % DAY)) / 1_000)) };
      return { ok: true, retryAfter: 0 };
    },
    spend(cost) {
      roll();
      hour.spent += cost;
      day.spent += cost;
    },
    spent() {
      roll();
      return { hour: hour.spent, day: day.spent };
    },
  };
}

/** Runs async jobs one at a time, in order: every send from the relayer key goes through one of these. */
export function serial() {
  let tail = Promise.resolve();
  return (job) => {
    const run = tail.then(job, job);
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
}

// ───────────────────────────── Errors from the chain ─────────────────────────────

const ERROR_ABI = [...new Map([...agentAccountFactoryAbi, ...agentAccountAbi].filter((x) => x.type === "error").map((x) => [x.name, x])).values()];
const ERROR_BY_SELECTOR = new Map(ERROR_ABI.map((x) => [toFunctionSelector(`${x.name}(${x.inputs.map((i) => i.type).join(",")})`), x.name]));
const FACTORY_ABI = [...agentAccountFactoryAbi.filter((x) => x.type !== "error"), ...ERROR_ABI];

/** The custom error a viem error carries (decoded by name or by selector), or null. */
export function revertName(e) {
  for (let x = e, depth = 0; x && depth < 12; x = x.cause, depth += 1) {
    if (x.data?.errorName) return x.data.errorName;
    if (typeof x.signature === "string" && ERROR_BY_SELECTOR.has(x.signature)) return ERROR_BY_SELECTOR.get(x.signature);
    const raw = typeof x.data === "string" ? x.data : typeof x.data?.data === "string" ? x.data.data : null;
    if (raw && ERROR_BY_SELECTOR.has(raw.slice(0, 10).toLowerCase())) return ERROR_BY_SELECTOR.get(raw.slice(0, 10).toLowerCase());
  }
  const text = String(e?.message ?? "");
  for (const x of ERROR_ABI) if (new RegExp(`\\b${x.name}\\b`).test(text)) return x.name;
  return null;
}

const errText = (e) => {
  const parts = [];
  for (let x = e, depth = 0; x && depth < 12; x = x.cause, depth += 1) parts.push(x.shortMessage, x.details, x.message);
  return parts.filter((p) => typeof p === "string").join(" ");
};
const shortErr = (e) => String(e?.shortMessage ?? e?.message ?? e).split("\n")[0].slice(0, 200);
const NONCE_RACE = /nonce too low|nonce has already been used|replacement transaction underpriced|already known|known transaction/i;
const NETWORK = /fetch failed|failed to fetch|timed? ?out|econnrefused|enotfound|socket hang up|http request failed|503|502/i;

// ───────────────────────────── The chain (viem) ─────────────────────────────

const withHeadroom = (gas) => (gas * 5n) / 4n + 50_000n;

/**
 * Everything the handler reads and sends, on a public client and the relayer's wallet client. The handler calls the
 * three senders (sendSetup, mint, sendGas) only from its one queue, so the relayer's nonces never race each other.
 */
export function makeRelayChain({ pub, wallet, settings, log = () => {} }) {
  const relayer = wallet.account.address;
  let venue = { at: 0, value: null };

  async function fees() {
    const block = await pub.getBlock();
    const floor = BigInt(Math.round(settings.minFeeGwei * 1e9));
    const tip = BigInt(Math.round(settings.tipGwei * 1e9));
    const base = block.baseFeePerGas ?? floor;
    let max = base * 2n + tip;
    if (max < floor) max = floor;
    return { maxFeePerGas: max, maxPriorityFeePerGas: tip > max ? max : tip };
  }

  async function retryNonce(send) {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await send();
      } catch (e) {
        if (attempt >= 2 || !NONCE_RACE.test(errText(e))) throw e;
        await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
      }
    }
  }

  async function settle(hash, value) {
    const receipt = await pub.waitForTransactionReceipt({ hash, timeout: settings.receiptTimeoutMs });
    const ok = receipt.status === "success";
    return { hash, ok, receipt, cost: receipt.gasUsed * (receipt.effectiveGasPrice ?? 0n) + (ok ? value : 0n) };
  }

  const setupArgs = (s) => [s.owner, s.agent, s.expiry, s.maxLeverage, s.maxMargin, s.deadline, s.signature];

  return {
    relayer,
    fees,
    nonce: (owner) => pub.readContract({ address: settings.factory, abi: agentAccountFactoryAbi, functionName: "nonces", args: [owner] }),
    /** AgentAccountFactory.setupMessage: the exact bytes the owner signs for this set-up at `nonce` (hex). */
    setupMessage: (s, nonce) =>
      pub.readContract({
        address: settings.factory,
        abi: agentAccountFactoryAbi,
        functionName: "setupMessage",
        args: [s.owner, s.agent, s.expiry, s.maxLeverage, s.maxMargin, nonce, s.deadline],
      }),
    async accountOf(owner) {
      const a = await pub.readContract({ address: settings.factory, abi: agentAccountFactoryAbi, functionName: "accountOf", args: [owner] });
      return /^0x0{40}$/i.test(a) ? null : a;
    },
    async policy(account, agent) {
      const [expiry, maxLeverage, maxMargin] = await pub.readContract({ address: account, abi: agentAccountAbi, functionName: "agents", args: [agent] });
      return { expiry: BigInt(expiry), maxLeverage: Number(maxLeverage), maxMargin: BigInt(maxMargin) };
    },
    async hasCode(address) {
      const code = await pub.getCode({ address });
      return typeof code === "string" && code !== "0x";
    },
    balance: (address) => pub.getBalance({ address }),
    collateral: (account) => pub.readContract({ address: settings.usdc, abi: testUSDCAbi, functionName: "balanceOf", args: [account] }),
    /** The largest leverage any listed market allows (EngineLens.getMarkets), cached for 10 minutes. */
    async venueMaxLeverage() {
      if (!settings.lens) return null;
      if (Date.now() - venue.at < 600_000) return venue.value;
      const markets = await pub.readContract({ address: settings.lens, abi: engineLensAbi, functionName: "getMarkets" });
      const max = markets.reduce((m, x) => Math.max(m, Number(x?.market?.maxLeverage ?? 0)), 0);
      venue = { at: Date.now(), value: max > 0 ? max : null };
      return venue.value;
    },
    /** eth_call, then eth_estimateGas, of the set-up from the relayer: a revert throws with its custom error. */
    async simulateSetup(s, value) {
      const call = { account: relayer, address: settings.factory, abi: FACTORY_ABI, functionName: "createAccountWithAgentBySig", args: setupArgs(s), value };
      await pub.simulateContract(call);
      const gas = await pub.estimateContractGas(call);
      return { gas: withHeadroom(gas), ...(await fees()) };
    },
    async sendSetup(s, { value, gas, maxFeePerGas, maxPriorityFeePerGas }) {
      const hash = await retryNonce(() =>
        wallet.writeContract({ address: settings.factory, abi: FACTORY_ABI, functionName: "createAccountWithAgentBySig", args: setupArgs(s), value, gas, maxFeePerGas, maxPriorityFeePerGas }),
      );
      const out = await settle(hash, value);
      let account = null;
      try {
        const [event] = parseEventLogs({ abi: agentAccountFactoryAbi, eventName: "AgentSetBySig", logs: out.receipt.logs });
        account = event?.args?.account ?? null;
      } catch {
        // Read it from the factory instead.
      }
      return { hash, ok: out.ok, cost: out.cost, account };
    },
    async mint(account, amount) {
      const call = { address: settings.usdc, abi: testUSDCAbi, functionName: "mint", args: [account, amount] };
      const gas = await pub.estimateContractGas({ ...call, account: relayer });
      const f = await fees();
      const hash = await retryNonce(() => wallet.writeContract({ ...call, gas: withHeadroom(gas), ...f }));
      const out = await settle(hash, 0n);
      return { hash, ok: out.ok, cost: out.cost };
    },
    async sendGas(to, value) {
      const f = await fees();
      const gas = await pub.estimateGas({ account: relayer, to, value }).catch(() => TRANSFER_GAS);
      const hash = await retryNonce(() => wallet.sendTransaction({ to, value, gas: gas > TRANSFER_GAS ? withHeadroom(gas) : TRANSFER_GAS, ...f }));
      const out = await settle(hash, value);
      return { hash, ok: out.ok, cost: out.cost };
    },
    log,
  };
}

// ───────────────────────────── The handler ─────────────────────────────

const json = (status, body, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers } });

const corsFor = (origin) => ({
  "access-control-allow-origin": origin,
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "content-type",
  "access-control-max-age": "600",
  vary: "origin",
});

/**
 * The relay. `chain`: makeRelayChain's interface (a fake in tests). `deps`: { now, log, ipLimiter, onSent }; onSent
 * runs after every transaction (the keeper's mount tops the relayer up from it). Returns { handle, health, stats }.
 */
export function createSetupRelay({ settings, chain, now = Date.now, log = () => {}, ipLimiter, onSent = () => {} }) {
  const ipLimit = ipLimiter ?? windowLimiter(settings.perIpPerHour, HOUR, now);
  const ownerLimit = windowLimiter(settings.perOwnerPerDay, DAY, now);
  const budget = gasBudget(settings.gasPerHour, settings.gasPerDay, now);
  const queue = serial();
  const inflight = new Map();
  const minted = new Set();
  const stats = { requests: 0, setups: 0, alreadyDone: 0, gasTopUps: 0, practiceMints: 0, refused: {}, lastError: null };
  const nowSec = () => Math.floor(now() / 1_000);
  const symbol = settings.practice ? "tUSDC" : "USDC";

  const refuse = (status, code, error, extra = {}, headers = {}) => {
    stats.refused[code] = (stats.refused[code] ?? 0) + 1;
    return { status, body: { ok: false, code, error, ...extra }, headers };
  };
  const limited = (code, error, retryAfter) => refuse(429, code, error, { retryAfter }, { "retry-after": String(retryAfter) });
  const failed = (where, e) => {
    stats.lastError = `${where}: ${shortErr(e)}`;
    log("relay", stats.lastError);
  };
  const spent = (out) => {
    budget.spend(out.cost);
    try {
      onSent(out);
    } catch {
      // Never let a top-up hook break a reply.
    }
  };

  async function venueMax() {
    try {
      return (await chain.venueMaxLeverage()) ?? settings.fallbackMaxLeverage;
    } catch {
      return settings.fallbackMaxLeverage;
    }
  }

  /** Whether `s.signature` is the owner's over the factory's message for this set-up at `nonce`. */
  async function signedAt(s, nonce) {
    const raw = await chain.setupMessage(s, nonce);
    try {
      const signer = await recoverMessageAddress({ message: { raw }, signature: s.signature });
      return signer.toLowerCase() === s.owner.toLowerCase();
    } catch {
      return false;
    }
  }

  /** The nonce the owner signed this set-up with: the current one, or one of the three before it (already used). */
  async function signedNonce(s, current) {
    if (await signedAt(s, current)) return current;
    const earlier = [1n, 2n, 3n].filter((d) => d <= current).map((d) => current - d);
    const hits = await Promise.all(earlier.map((k) => signedAt(s, k)));
    const i = hits.indexOf(true);
    return i >= 0 ? earlier[i] : null;
  }

  /** Practice deployments: the practice dollars, once per owner, unless the account already holds that much. In a job. */
  async function practiceMint(owner, account) {
    if (settings.practiceDollars === 0n || !account) return null;
    const key = owner.toLowerCase();
    const none = (skipped, extra = {}) => ({ minted: "0", skipped, ...extra });
    if (minted.has(key)) return none("once-per-owner");
    const have = await chain.collateral(account).catch(() => 0n);
    if (have >= settings.practiceDollars) {
      minted.add(key);
      return none("has-funds");
    }
    try {
      const f = await chain.fees();
      const room = budget.room(MINT_GAS * f.maxFeePerGas);
      if (!room.ok) return none(room.code);
      const out = await chain.mint(account, settings.practiceDollars);
      spent(out);
      if (!out.ok) return none("reverted", { txHash: out.hash });
      minted.add(key);
      stats.practiceMints += 1;
      log("relay", `minted ${formatUnits(settings.practiceDollars, 6)} practice ${symbol} into ${account} for ${owner}: ${out.hash}`);
      return { minted: formatUnits(settings.practiceDollars, 6), txHash: out.hash };
    } catch (e) {
      failed("practice mint", e);
      return none("failed");
    }
  }

  /** The set-up landed already (front-run, or a retry): success if the key is approved, with its gas topped up. In a job. */
  async function alreadyDone(s) {
    const account = await chain.accountOf(s.owner);
    const policy = account ? await chain.policy(account, s.agent) : null;
    if (!policy || policy.expiry <= BigInt(nowSec())) {
      return refuse(409, "already-used", "This approval was already used, and that key is no longer approved. Sign a new one.");
    }
    stats.alreadyDone += 1;
    let gas = null;
    if (settings.agentGas > 0n) {
      const have = await chain.balance(s.agent).catch(() => settings.agentGas);
      if (have < settings.agentGas) {
        const amount = settings.agentGas - have;
        const f = await chain.fees();
        const room = budget.room(TRANSFER_GAS * f.maxFeePerGas + amount);
        const owner = room.ok ? await ownerLimit.take(s.owner.toLowerCase()) : { ok: false };
        if (!room.ok || !owner.ok) gas = { sent: "0", skipped: room.ok ? "rate-owner" : room.code };
        else {
          try {
            const out = await chain.sendGas(s.agent, amount);
            spent(out);
            if (out.ok) stats.gasTopUps += 1;
            gas = { sent: out.ok ? formatEther(amount) : "0", txHash: out.hash };
            log("relay", `topped up key ${s.agent} of ${s.owner} with ${formatEther(amount)}: ${out.hash}`);
          } catch (e) {
            failed("gas top-up", e);
            gas = { sent: "0", skipped: "failed" };
          }
        }
      }
    }
    const practice = await practiceMint(s.owner, account);
    return { status: 200, body: { ok: true, alreadyDone: true, owner: s.owner, agent: s.agent, account, gas, practice } };
  }

  function simulationRefusal(e) {
    const name = revertName(e);
    if (name === "SignatureExpired") return refuse(400, "signature-expired", "This approval has expired. Sign a new one.");
    if (name === "InvalidPolicy" || name === "ZeroAddress") return refuse(400, "invalid-policy", "These limits are not allowed (expiry, leverage or margin). Sign again with others.");
    if (name === "GasTopUpFailed") return refuse(400, "agent-refused-gas", "The trading key did not accept its gas. Use a plain key.");
    const text = errText(e);
    if (/insufficient funds|exceeds balance|gas required exceeds/i.test(text)) return refuse(503, "relayer-empty", "The relay is out of gas right now. Try again later.");
    if (NETWORK.test(text)) return refuse(503, "rpc-unavailable", "The relay cannot reach the chain right now. Try again in a minute.");
    failed("simulation", e);
    return refuse(502, "simulation-failed", "The set-up would fail on chain. Sign again, or try again later.", name ? { reason: name } : {});
  }

  /** A set-up signed at the owner's current nonce: simulate, check the limits, send, then the practice dollars. In a job. */
  async function fresh(s, nonce) {
    let sim;
    try {
      sim = await chain.simulateSetup(s, settings.agentGas);
    } catch (e) {
      if (revertName(e) === "InvalidSignature") {
        // Used by someone else first (another relayer, or this one a moment ago), or a contract wallet said no.
        const moved = await chain.nonce(s.owner).catch(() => nonce);
        if (moved > nonce) return alreadyDone(s);
        return refuse(401, "invalid-signature", "The signature is not this wallet's approval of these settings. Sign again.");
      }
      return simulationRefusal(e);
    }
    const mintCost = settings.practiceDollars > 0n && !minted.has(s.owner.toLowerCase()) ? MINT_GAS * sim.maxFeePerGas : 0n;
    const room = budget.room(sim.gas * sim.maxFeePerGas + settings.agentGas + mintCost);
    if (!room.ok) {
      return limited(room.code, room.code === "budget-hour" ? "The relay has spent its gas for this hour. Try again later." : "The relay has spent its gas for today. Try again tomorrow.", room.retryAfter);
    }
    const owner = await ownerLimit.take(s.owner.toLowerCase());
    if (!owner.ok) return limited("rate-owner", "This wallet has set up enough keys for today. Try again tomorrow.", owner.retryAfter);
    let out;
    try {
      out = await chain.sendSetup(s, { value: settings.agentGas, ...sim });
    } catch (e) {
      failed("send", e);
      if (/insufficient funds/i.test(errText(e))) return refuse(503, "relayer-empty", "The relay is out of gas right now. Try again later.");
      return refuse(502, "send-failed", "The set-up could not be sent. Try again in a minute.");
    }
    spent(out);
    if (!out.ok) {
      log("relay", `set-up for ${s.owner} reverted: ${out.hash}`);
      return refuse(502, "reverted", "The set-up was sent but reverted. Sign again.", { txHash: out.hash });
    }
    stats.setups += 1;
    const account = out.account ?? (await chain.accountOf(s.owner).catch(() => null));
    log("relay", `approved key ${s.agent} for ${s.owner} on account ${account}: ${out.hash}`);
    const practice = await practiceMint(s.owner, account);
    return { status: 200, body: { ok: true, owner: s.owner, agent: s.agent, account, txHash: out.hash, agentGas: formatEther(settings.agentGas), practice } };
  }

  async function setup(body, clientIp) {
    const parsed = parseSetup(body, {
      nowSeconds: nowSec(),
      venueMaxLeverage: await venueMax(),
      maxDeadlineSeconds: settings.maxDeadlineSeconds,
      maxExpirySeconds: settings.maxExpirySeconds,
    });
    if (!parsed.ok) return refuse(parsed.status, parsed.code, parsed.error, parsed.field ? { field: parsed.field } : {});
    const s = parsed.setup;
    const ip = await ipLimit.take(ipKey(clientIp));
    if (!ip.ok) return limited("rate-ip", "Too many set-ups from this network. Try again later.", ip.retryAfter);
    const owner = await ownerLimit.peek(s.owner.toLowerCase());
    if (!owner.ok) return limited("rate-owner", "This wallet has set up enough keys for today. Try again tomorrow.", owner.retryAfter);

    let current;
    try {
      current = BigInt(await chain.nonce(s.owner));
    } catch (e) {
      failed("nonce", e);
      return refuse(503, "rpc-unavailable", "The relay cannot reach the chain right now. Try again in a minute.");
    }
    // Checked here, before any gas: whose signature is this, and at which nonce?
    let at;
    try {
      at = await signedNonce(s, current);
    } catch (e) {
      failed("setupMessage", e);
      return refuse(503, "rpc-unavailable", "The relay cannot reach the chain right now. Try again in a minute.");
    }
    if (at === null && !(await chain.hasCode(s.owner).catch(() => false))) {
      return refuse(401, "signature-mismatch", "The signature is not this wallet's approval of these settings. Sign again.");
    }
    if (at !== null && at < current) return queue(() => alreadyDone(s));
    // A contract wallet (ERC-1271) is left to the factory's own check in the simulation.
    const id = `${s.owner.toLowerCase()}:${current}:${s.signature}`;
    if (!inflight.has(id)) {
      inflight.set(
        id,
        queue(() => fresh(s, current)).finally(() => inflight.delete(id)),
      );
    }
    return inflight.get(id);
  }

  async function health() {
    const [balance, fees, max] = await Promise.all([chain.balance(chain.relayer).catch(() => null), chain.fees().catch(() => null), venueMax()]);
    const oneSetup = fees ? NEW_ACCOUNT_GAS * fees.maxFeePerGas + settings.agentGas : null;
    const room = oneSetup !== null ? budget.room(oneSetup) : { ok: false };
    const used = budget.spent();
    const ok = balance !== null && oneSetup !== null && balance >= oneSetup && room.ok && Boolean(settings.factory);
    return {
      ok,
      chainId: settings.chainId,
      factory: settings.factory,
      relayer: chain.relayer,
      balance: balance === null ? null : formatEther(balance),
      agentGas: formatEther(settings.agentGas),
      practiceDollars: formatUnits(settings.practiceDollars, 6),
      limits: {
        perIpPerHour: settings.perIpPerHour,
        perOwnerPerDay: settings.perOwnerPerDay,
        gasPerHour: formatEther(settings.gasPerHour),
        gasPerDay: formatEther(settings.gasPerDay),
        spentThisHour: formatEther(used.hour),
        spentToday: formatEther(used.day),
        maxLeverage: max,
        maxExpiryDays: Math.round(settings.maxExpirySeconds / 86_400),
        deadlineMinutes: Math.round(settings.maxDeadlineSeconds / 60),
      },
      ...(balance === null ? { error: "rpc-unavailable" } : !room.ok && oneSetup !== null ? { error: room.code } : balance !== null && oneSetup !== null && balance < oneSetup ? { error: "relayer-empty" } : {}),
    };
  }

  async function handle(request, { clientIp = "" } = {}) {
    let url;
    try {
      url = new URL(request.url);
    } catch {
      return json(400, { ok: false, code: "bad-request", error: "Bad URL." });
    }
    const path = url.pathname.replace(/\/+$/, "");
    const isHealth = /\/setup\/health$/.test(path);
    const isSetup = !isHealth && /\/setup$/.test(path);
    if (!isHealth && !isSetup) return json(404, { ok: false, code: "not-found", error: "Use POST /setup or GET /setup/health." });

    // CORS keeps other sites from using the relay from their visitors' browsers; the limits bound everyone else.
    const origin = request.headers.get("origin") ?? "";
    const allowed = originAllowed(settings, origin);
    const cors = allowed ? corsFor(origin) : { vary: "origin" };
    if (request.method === "OPTIONS") {
      return allowed ? new Response(null, { status: 204, headers: cors }) : json(403, { ok: false, code: "origin", error: "This site may not use the set-up relay." }, cors);
    }
    if (isHealth) {
      if (request.method !== "GET") return json(405, { ok: false, code: "method", error: "Use GET." }, { ...cors, allow: "GET, OPTIONS" });
      try {
        return json(200, await health(), cors);
      } catch (e) {
        failed("health", e);
        return json(503, { ok: false, code: "rpc-unavailable", error: "The relay cannot reach the chain right now." }, cors);
      }
    }
    if (request.method !== "POST") return json(405, { ok: false, code: "method", error: "Use POST." }, { ...cors, allow: "POST, OPTIONS" });
    if (!allowed) return json(403, { ok: false, code: "origin", error: "This site may not use the set-up relay." }, cors);
    if (!/^application\/json\b/i.test(request.headers.get("content-type") ?? "")) return json(415, { ok: false, code: "content-type", error: "Send JSON." }, cors);
    if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) return json(413, { ok: false, code: "too-large", error: "The request is too large." }, cors);
    const text = await request.text();
    if (new TextEncoder().encode(text).length > MAX_BODY_BYTES) return json(413, { ok: false, code: "too-large", error: "The request is too large." }, cors);
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      return json(400, { ok: false, code: "bad-json", error: "The request is not valid JSON." }, cors);
    }
    stats.requests += 1;
    let result;
    try {
      result = await setup(body, clientIp);
    } catch (e) {
      failed("setup", e);
      result = refuse(500, "internal", "Unexpected error. Try again in a minute.");
    }
    return json(result.status, result.body, { ...cors, ...result.headers });
  }

  return { handle, health, stats, settings };
}

// ───────────────────────────── Entry points ─────────────────────────────

const keyOf = (raw) => (typeof raw === "string" && /^0x[0-9a-fA-F]{64}$/.test(raw.trim()) ? raw.trim() : null);

/**
 * The relay from a host's environment (ops/setup-relay: Worker and Node). Needs RPC_URL (or RPC_URLS), RELAYER_KEY
 * (a host secret) and the factory (AGENT_FACTORY_ADDRESS, or a deployment object). `deps.chain` replaces the chain
 * (tests); `deps.ipLimiter` the per-IP limit (a Workers rate-limiting binding).
 */
export function relayFromEnv(env = {}, { deployment = {}, chain, ipLimiter, log = (...a) => console.log(...a), now } = {}) {
  const settings = readRelaySettings(env, deployment);
  if (!settings.factory) throw new Error("set AGENT_FACTORY_ADDRESS (or DEPLOYMENT)");
  let relayChain = chain;
  if (!relayChain) {
    const key = keyOf(env.RELAYER_KEY);
    if (!key) throw new Error("set RELAYER_KEY (the relayer's private key, a host secret)");
    const urls = [...new Set([...String(env.RPC_URLS ?? "").split(/[\s,]+/), env.RPC_URL || deployment.rpcUrl].filter(Boolean))];
    if (!urls.length) throw new Error("set RPC_URL");
    const viemChain = defineChain({
      id: settings.chainId,
      name: settings.chainId === 5_042_002 ? "Arc Testnet" : `chain ${settings.chainId}`,
      nativeCurrency: { name: "USDC", symbol: "USDC", decimals: 18 },
      rpcUrls: { default: { http: [urls[0]] } },
    });
    const transport = fallback(
      urls.map((u) => http(u, { retryCount: 1, timeout: 15_000 })),
      { rank: false },
    );
    const pub = createPublicClient({ chain: viemChain, transport, pollingInterval: settings.chainId === 31_337 ? 150 : 700 });
    const wallet = createWalletClient({ chain: viemChain, transport, account: privateKeyToAccount(key) });
    relayChain = makeRelayChain({ pub, wallet, settings, log });
  }
  return createSetupRelay({ settings, chain: relayChain, log, ipLimiter, ...(now ? { now } : {}) });
}

/** Whether a node:http request is for the relay (POST/OPTIONS /setup, GET/OPTIONS /setup/health). */
export const isRelayPath = (url) => /\/setup(\/health)?\/?$/.test(String(url ?? "").split("?")[0]);

/** node:http (req, res) for a Web handler: body capped at MAX_BODY_BYTES, client IP per TRUST_PROXY, never throws. */
export function nodeServe(handle, { trustProxy = false } = {}) {
  return (req, res) => {
    void (async () => {
      try {
        const chunks = [];
        let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > MAX_BODY_BYTES) {
            res.writeHead(413, { "content-type": "application/json" }).end(JSON.stringify({ ok: false, code: "too-large", error: "The request is too large." }));
            return;
          }
          chunks.push(chunk);
        }
        const headers = new Headers();
        for (const [name, value] of Object.entries(req.headers)) {
          if (Array.isArray(value)) for (const v of value) headers.append(name, v);
          else if (value !== undefined) headers.set(name, value);
        }
        const method = req.method ?? "GET";
        const request = new Request(new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`), {
          method,
          headers,
          body: ["GET", "HEAD", "OPTIONS"].includes(method) ? undefined : Buffer.concat(chunks),
        });
        const response = await handle(request, { clientIp: clientIpOf(req.headers, req.socket?.remoteAddress ?? "", trustProxy) });
        res.writeHead(response.status, Object.fromEntries(response.headers));
        res.end(Buffer.from(await response.arrayBuffer()));
      } catch {
        try {
          if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: false, code: "internal", error: "Unexpected error." }));
        } catch {
          // The socket is gone.
        }
      }
    })();
  };
}

/** The public https URL the relay is reached at: SETUP_RELAY_PUBLIC_URL, or the first line of SETUP_RELAY_URL_FILE. */
async function publicUrlReader(env) {
  const valid = (raw) => {
    const text = String(raw ?? "").trim().split(/\s+/)[0] ?? "";
    return /^https:\/\/[^\s/]+(\/[^\s]*)?$/i.test(text) ? text.replace(/\/+$/, "") : null;
  };
  if (env.SETUP_RELAY_PUBLIC_URL) {
    const url = valid(env.SETUP_RELAY_PUBLIC_URL);
    return () => url;
  }
  if (!env.SETUP_RELAY_URL_FILE) return () => null;
  const { readFileSync } = await import("node:fs");
  let cached = { at: 0, url: null };
  return () => {
    if (Date.now() - cached.at > 5_000) {
      let url = null;
      try {
        url = valid(readFileSync(env.SETUP_RELAY_URL_FILE, "utf8"));
      } catch {
        url = null;
      }
      cached = { at: Date.now(), url };
    }
    return cached.url;
  };
}

/**
 * The keeper's hook (main.mjs): the relay on the keeper's PORT server, with the relayer key `role("relayer")`
 * derived from DEPLOYER_KEY like the other roles (or RELAYER_KEY), topped up from the funder like the publisher.
 * On with SETUP_RELAY=1; by default only for a practice deployment and never in executor mode. Returns null when
 * off, else { serve(req, res) -> handled?, publicUrl(), relayer, stats }. Never throws.
 */
export async function mountSetupRelay({ env = process.env, pub, chain, transport, addresses = {}, key, funder = null, log = () => {}, executorOnly = false }) {
  try {
    let deployment = {};
    if (env.DEPLOYMENT) {
      const { readFileSync } = await import("node:fs");
      deployment = JSON.parse(readFileSync(env.DEPLOYMENT, "utf8"));
    }
    const settings = readRelaySettings(env, {
      ...deployment,
      chainId: addresses.chainId ?? deployment.chainId,
      agentFactory: addresses.factory ?? deployment.agentFactory,
      usdc: addresses.usdc ?? deployment.usdc,
      lens: addresses.lens ?? deployment.lens,
    });
    const flag = String(env.SETUP_RELAY ?? "").trim();
    const on = flag === "" ? settings.practice && !executorOnly : truthy(flag);
    if (!on) return null;
    if (!settings.factory) {
      log("relay", "set-up relay off: the deployment has no agent factory");
      return null;
    }
    if (!env.RELAYER_KEY && !env.SEED && !env.DEPLOYER_KEY) {
      log("relay", "set-up relay off: set RELAYER_KEY, SEED or DEPLOYER_KEY");
      return null;
    }
    const wallet = createWalletClient({ chain, transport, account: privateKeyToAccount(key("RELAYER_KEY", "relayer")) });
    const relayChain = makeRelayChain({ pub, wallet, settings, log });
    const relayer = wallet.account.address;

    // Gas for the relayer, from the funder (the deployer), the way the keeper tops up its own role keys.
    const min = nativeOr(env.MIN_GAS_USDC, "1");
    const amount = nativeOr(env.TOP_UP_USDC, "3");
    let lastTopUp = 0;
    const topUp = async (force = false) => {
      if (!funder || funder.account.address.toLowerCase() === relayer.toLowerCase()) return;
      if (!force && Date.now() - lastTopUp < 60_000) return;
      lastTopUp = Date.now();
      try {
        if ((await pub.getBalance({ address: relayer })) >= min) return;
        const hash = await funder.sendTransaction({ to: relayer, value: amount, ...(await relayChain.fees()) });
        await pub.waitForTransactionReceipt({ hash, timeout: 60_000 });
        log("relay", `topped up the relayer ${relayer} with ${formatEther(amount)} USDC: ${hash}`);
      } catch (e) {
        log("relay", `relayer top-up failed: ${shortErr(e)}`);
      }
    };
    const relay = createSetupRelay({ settings, chain: relayChain, log, onSent: () => void topUp() });
    const serve = nodeServe(relay.handle, { trustProxy: settings.trustProxy });
    const publicUrl = await publicUrlReader(env);
    const timer = setInterval(() => void topUp(true), 300_000);
    timer.unref?.();
    void topUp(true);
    if (!env.PORT) log("relay", "set-up relay has no server: set PORT");
    log(
      "relay",
      JSON.stringify({
        relayer,
        factory: settings.factory,
        chainId: settings.chainId,
        practice: settings.practice,
        agentGas: formatEther(settings.agentGas),
        practiceDollars: formatUnits(settings.practiceDollars, 6),
        origins: [...settings.origins],
        dev: settings.dev,
        trustProxy: settings.trustProxy,
        funder: funder?.account.address ?? null,
      }),
    );
    return {
      relayer,
      stats: relay.stats,
      publicUrl,
      serve(req, res) {
        if (!isRelayPath(req.url)) return false;
        serve(req, res);
        return true;
      },
    };
  } catch (e) {
    log("relay", `set-up relay off: ${shortErr(e)}`);
    return null;
  }
}
