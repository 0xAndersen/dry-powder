// For wallets: Dry Powder trades as call bundles the user's wallet signs. The builders read the chain through a
// DryPowder client (no key needed) and return plain { to, data, value } calls; sendCalls() hands them to any EIP-1193
// provider, as one atomic EIP-5792 batch (wallet_sendCalls) where the wallet supports it and as transactions one
// after another where it does not; waitForCalls() waits for the result. The quote, risk and order-building code is
// the client's own, so a bundle places exactly the order `DryPowder.open()` would.
import { type Address, type Hex, encodeFunctionData, getAddress, hexToBigInt, isAddress, maxUint256, numberToHex, parseEventLogs, zeroAddress } from "viem";
import { perpEngineAbi, testUSDCAbi } from "./abi.js";
import { type DryPowder, type Market, type Order, type Position, type Quote, closeBound, closeSizeOf, openOrderCall } from "./client.js";
import { DryPowderError } from "./errors.js";
import { needsKeeperOrders } from "./risk.js";

/** One call of a bundle. `label` says what it does, for the wallet's own screen; sendCalls() does not send it. */
export interface Call {
  to: Address;
  data: Hex;
  value: bigint;
  label?: string;
}

export interface OpenCallsInput {
  /** The address that signs and trades: the wallet's account (an EOA, or a smart account). */
  trader: Address;
  /** Symbol ("BTC-USD-TURBO", "BTC", "BTC-TURBO") or market id. */
  market: string;
  isLong: boolean;
  /** USDC, 6 decimals: the most this position can lose. */
  margin: bigint;
  /** 1 to the market's maximum. */
  leverage: number;
  takeProfit?: bigint;
  stopLoss?: bigint;
  /**
   * Who referred the trader: a wallet's or front-end's builder address. Set on the engine with this bundle when the
   * trader has none yet (once, for good): the trader pays 5% less on every fee and the referrer earns 10% of them.
   */
  referrer?: Address;
  /** Good-til-time, seconds from now (chain time): the order cannot fill after that. */
  expiresIn?: number;
  /** Good-til-time as a unix time. Pass this or `expiresIn`. */
  expiresAt?: number;
  /** Worst fill, in bps from the on-chain price. Default 50. */
  slippageBps?: number;
  /** A resting limit order instead of a market order. */
  limitPrice?: bigint;
  /** "exact" (default) approves what this order escrows; "unlimited" approves once for good. */
  approve?: "exact" | "unlimited";
  /** Refuse to build when the trader holds less collateral than the order escrows. Default true. */
  checkBalance?: boolean;
}

export interface OpenCalls {
  calls: Call[];
  /** The worst case and the fees, as `DryPowder.quote()` gives them (referred when this bundle sets the referrer). */
  quote: Quote;
}

/**
 * The calls that open a position (or add to the one held on that side) with a keeper-filled order, for
 * `wallet_sendCalls`: an approval only when the trader's allowance is short of what the order escrows,
 * `setReferrer` only when a referrer is given and the trader has none, then the order with its escrow (margin, the
 * most the open fee can be, and one keeper fee per order and bracket; unused fee budget comes back at the fill).
 */
export async function buildOpenCalls(dp: DryPowder, input: OpenCallsInput): Promise<OpenCalls> {
  const trader = addressOf(input.trader, "trader");
  const referrer = input.referrer === undefined ? null : addressOf(input.referrer, "referrer");
  const engine = dp.deployment.engine;
  const current = await read<Address>(dp, engine, perpEngineAbi, "referrerOf", [trader]);
  // A trader cannot refer itself, and a referrer is set once: otherwise the referral is left out.
  const link = referrer !== null && referrer !== zeroAddress && current === zeroAddress && referrer.toLowerCase() !== trader.toLowerCase();
  const intent = {
    market: input.market,
    side: input.isLong ? ("long" as const) : ("short" as const),
    margin: input.margin,
    leverage: input.leverage,
    takeProfit: input.takeProfit,
    stopLoss: input.stopLoss,
    slippageBps: input.slippageBps,
    limitPrice: input.limitPrice,
    expiresIn: input.expiresIn,
    expiresAt: input.expiresAt,
  };
  const quote = await dp.quote(intent, { trader, referred: link || current !== zeroAddress });
  if (quote.risk.stopPastLiquidation) throw new DryPowderError("STOP_PAST_LIQUIDATION", "the stop-loss is past the liquidation price: liquidation would come first");

  const usdc = dp.deployment.usdc;
  const [allowance, balance] = await Promise.all([
    read<bigint>(dp, usdc, testUSDCAbi, "allowance", [trader, engine]),
    input.checkBalance === false ? Promise.resolve(null) : read<bigint>(dp, usdc, testUSDCAbi, "balanceOf", [trader]),
  ]);
  if (balance !== null && balance < quote.required) {
    throw new DryPowderError("ERC20InsufficientBalance", `the order escrows ${usdText(quote.required)} USDC and the trader holds ${usdText(balance)}`);
  }

  const calls: Call[] = [];
  if (allowance < quote.required) calls.push(approveCall(usdc, engine, input.approve === "unlimited" ? maxUint256 : quote.required));
  if (link) {
    calls.push({ to: engine, data: encodeFunctionData({ abi: perpEngineAbi, functionName: "setReferrer", args: [referrer!] }), value: 0n, label: `Link referrer ${referrer}` });
  }
  const order = openOrderCall(quote, intent);
  const what = `${input.isLong ? "Long" : "Short"} ${quote.market.symbol} at ${input.leverage}x with ${usdText(quote.margin)} USDC`;
  calls.push({
    to: engine,
    // biome-ignore lint: the two order functions' argument tuples
    data: encodeFunctionData({ abi: perpEngineAbi, functionName: order.functionName, args: order.args } as any),
    value: 0n,
    label: input.limitPrice !== undefined ? `${what} (limit)` : what,
  });
  return { calls, quote };
}

export interface CloseCallsInput {
  trader: Address;
  market: string;
  /** USDC notional to close; omitted (and no `fraction`): all of it. */
  size?: bigint;
  /** Share of the position to close, 0..1. */
  fraction?: number;
  /** Worst fill, in bps beyond the bid (a long) or the ask (a short). Default 50. */
  slippageBps?: number;
  /**
   * Close in the same transaction at the on-chain price instead of a keeper Close order. Only Standard markets at
   * 100x and below, and only while that price is fresh (it reverts OraclePriceStale otherwise): the keeper order is
   * the default because it fills at the next price whenever the wallet sends it.
   */
  direct?: boolean;
  /** As in buildOpenCalls. */
  approve?: "exact" | "unlimited";
}

export interface CloseCalls {
  calls: Call[];
  position: Position;
  market: Market;
  /** True when a keeper Close order closes it (one keeper fee, escrowed when the order is new). */
  viaKeeper: boolean;
  /** Notional closed; 0n: everything. */
  size: bigint;
  /** The worst price accepted (0n: any, for a settled dated market). */
  worstPrice: bigint;
}

/**
 * The calls that close a position, or part of it: a keeper Close order (above 100x and in the Turbo markets the only
 * way), with an approval of its keeper fee when the allowance is short and the order is new (moving an existing close
 * order is free). A settled dated market closes directly at its settlement price.
 */
export async function buildCloseCalls(dp: DryPowder, input: CloseCallsInput): Promise<CloseCalls> {
  const trader = addressOf(input.trader, "trader");
  const market = await dp.market(input.market);
  const position = (await dp.positions(trader)).find((p) => p.marketId.toLowerCase() === market.id.toLowerCase());
  if (!position) throw new DryPowderError("PositionNotFound", `${trader} has no ${market.symbol} position`);
  const size = closeSizeOf(position.size, { size: input.size, fraction: input.fraction });
  const engine = dp.deployment.engine;
  const label = `Close ${size === 0n ? "" : "part of "}${market.symbol} (${position.isLong ? "long" : "short"})`;

  if (market.settled) {
    const data = encodeFunctionData({ abi: perpEngineAbi, functionName: "closePosition", args: [market.id, size, 0n, []] });
    return { calls: [{ to: engine, data, value: 0n, label: `${label} at the settlement price` }], position, market, viaKeeper: false, size, worstPrice: 0n };
  }
  const worstPrice = closeBound(market, position.isLong, BigInt(input.slippageBps ?? 50));
  const keeperOnly = needsKeeperOrders(position.size, position.margin, market.feeModel);
  if (input.direct && keeperOnly) {
    throw new DryPowderError(market.feeModel === "upside" ? "OrdersOnly" : "HighLeverageNeedsOrder", `${market.symbol} at this leverage closes only through a keeper order`);
  }
  if (input.direct) {
    if (worstPrice === 0n) throw new DryPowderError("OraclePriceUnavailable", `${market.symbol} has no price to bound the close`);
    const data = encodeFunctionData({ abi: perpEngineAbi, functionName: "closePosition", args: [market.id, size, worstPrice, []] });
    return { calls: [{ to: engine, data, value: 0n, label }], position, market, viaKeeper: false, size, worstPrice };
  }

  const calls: Call[] = [];
  if (position.closeOrderId === 0n) {
    const fee = await read<bigint>(dp, engine, perpEngineAbi, "executionFee", []);
    const allowance = await read<bigint>(dp, dp.deployment.usdc, testUSDCAbi, "allowance", [trader, engine]);
    if (allowance < fee) calls.push(approveCall(dp.deployment.usdc, engine, input.approve === "unlimited" ? maxUint256 : fee));
  }
  calls.push({ to: engine, data: encodeFunctionData({ abi: perpEngineAbi, functionName: "setTriggerOrder", args: [market.id, 3, worstPrice, size] }), value: 0n, label });
  return { calls, position, market, viaKeeper: true, size, worstPrice };
}

export interface CancelCallsInput {
  trader: Address;
  /** These orders; omitted: every order of the trader (of `market`, if given). */
  orderIds?: bigint[];
  market?: string;
}

/** One `cancelOrder` call per order, each refunding its escrow. Refuses ids that are not the trader's resting orders. */
export async function buildCancelCalls(dp: DryPowder, input: CancelCallsInput): Promise<{ calls: Call[]; orders: Order[] }> {
  const trader = addressOf(input.trader, "trader");
  const all = await dp.orders(trader);
  const market = input.market ? await dp.market(input.market) : null;
  let orders = market ? all.filter((o) => o.marketId.toLowerCase() === market.id.toLowerCase()) : all;
  if (input.orderIds) {
    const wanted = input.orderIds.map((id) => BigInt(id));
    const missing = wanted.filter((id) => !orders.some((o) => o.id === id));
    if (missing.length > 0) throw new DryPowderError("OrderNotFound", `not resting orders of ${trader}${market ? ` on ${market.symbol}` : ""}: ${missing.join(", ")}`);
    orders = wanted.map((id) => orders.find((o) => o.id === id)!);
  }
  const engine = dp.deployment.engine;
  const calls = orders.map((o) => ({ to: engine, data: encodeFunctionData({ abi: perpEngineAbi, functionName: "cancelOrder", args: [o.id] }), value: 0n, label: `Cancel order #${o.id}` }));
  return { calls, orders };
}

// ── Sending: EIP-5792 where the wallet supports it, one transaction at a time where it does not ──

/** Any EIP-1193 provider: window.ethereum, a WalletConnect provider, a viem client. */
export interface Eip1193Provider {
  request(args: { method: string; params?: unknown }): Promise<unknown>;
}

export interface SentCalls {
  /** The EIP-5792 batch id (atomic), else the last transaction's hash. */
  id: string;
  /** The wallet runs the calls as one atomic batch: all of them or none. */
  atomic: boolean;
  chainId: number;
  from: Address;
  /** Sequential sends: each transaction's hash, in order. Atomic: empty (waitForCalls returns the receipts). */
  hashes: Hex[];
  /** Where the calls went, so waitForCalls only reads events those contracts emitted. */
  targets: Address[];
}

export interface SendCallsOptions {
  chainId: number;
  /** The sending account. Default: the wallet's first account (asked for when none is connected). */
  from?: Address;
  /** Send one transaction at a time even if the wallet offers atomic batches. */
  sequential?: boolean;
  /** Sequential sends wait for each transaction before the next (an order needs its approval mined). Default 120 s each. */
  timeoutMs?: number;
  pollMs?: number;
}

/**
 * Sends `calls` from the user's wallet. With an atomic batch capability for `chainId` (`wallet_getCapabilities`:
 * `atomic` supported or ready, or EIP-5792 v1's `atomicBatch`) it is one `wallet_sendCalls` request, atomic required;
 * otherwise one `eth_sendTransaction` per call, each mined before the next is sent (the wallet is first switched to
 * `chainId`). Resolves once everything is submitted: use `waitForCalls` for the outcome.
 */
export async function sendCalls(provider: Eip1193Provider, calls: readonly Call[], opts: SendCallsOptions): Promise<SentCalls> {
  if (calls.length === 0) throw new DryPowderError("BAD_ARGUMENTS", "no calls to send");
  const chainHex = numberToHex(opts.chainId);
  const from = opts.from ? addressOf(opts.from, "from") : await accountOf(provider);
  const targets = [...new Set(calls.map((c) => getAddress(c.to)))];
  const wire = calls.map((c) => ({ to: c.to, data: c.data, value: numberToHex(c.value) }));

  if (!opts.sequential && (await atomicSupported(provider, from, chainHex))) {
    let result: unknown = null;
    let batched = true;
    try {
      result = await provider.request({ method: "wallet_sendCalls", params: [{ version: "2.0.0", from, chainId: chainHex, atomicRequired: true, calls: wire }] });
    } catch (e) {
      if (codeOf(e) === 5760) batched = false; // atomicity not supported after all: one transaction at a time below
      else if (looksLikeVersionError(e)) {
        // An EIP-5792 v1 wallet: the same request in its shape (v1 batches are atomic by definition).
        result = await provider.request({ method: "wallet_sendCalls", params: [{ version: "1.0", from, chainId: chainHex, calls: wire }] });
      } else throw e;
    }
    if (batched) {
      const id = typeof result === "string" ? result : (result as { id?: unknown } | null)?.id;
      if (typeof id !== "string" || id === "") throw new DryPowderError("CALLS_FAILED", "the wallet returned no batch id");
      return { id, atomic: true, chainId: opts.chainId, from, hashes: [], targets };
    }
  }

  await ensureChain(provider, opts.chainId);
  const hashes: Hex[] = [];
  for (const [i, call] of wire.entries()) {
    const hash = (await provider.request({ method: "eth_sendTransaction", params: [{ from, ...call }] })) as Hex;
    hashes.push(hash);
    if (i < wire.length - 1) {
      const receipt = await receiptOf(provider, hash, opts.timeoutMs ?? 120_000, opts.pollMs ?? 1_000);
      if (receipt.status !== "success") throw new DryPowderError("REVERTED", `call ${i + 1} of ${wire.length} (${calls[i]!.label ?? call.to}) reverted: ${hash}`);
    }
  }
  return { id: hashes[hashes.length - 1]!, atomic: false, chainId: opts.chainId, from, hashes, targets };
}

export interface CallsReceipt {
  transactionHash: Hex;
  status: "success" | "reverted";
  blockNumber: bigint;
  logs: { address: Address; topics: Hex[]; data: Hex }[];
}

export interface CallsResult {
  status: "success" | "reverted";
  receipts: CallsReceipt[];
  /** Orders the calls created or moved (OrderCreated / OrderUpdated), in order: pass one to `dp.waitForFill`. */
  orderIds: bigint[];
}

/**
 * Waits until the calls are mined: polls `wallet_getCallsStatus` for an atomic batch, the receipts for sequential
 * sends. Throws if the wallet gives up on the batch (status 400) or nothing is mined within `timeoutMs`.
 */
export async function waitForCalls(provider: Eip1193Provider, sent: SentCalls, opts: { timeoutMs?: number; pollMs?: number } = {}): Promise<CallsResult> {
  const timeoutMs = opts.timeoutMs ?? 120_000;
  const pollMs = opts.pollMs ?? 1_000;
  let receipts: CallsReceipt[];
  let status: CallsResult["status"];
  if (sent.atomic) {
    const until = Date.now() + timeoutMs;
    for (;;) {
      const s = (await provider.request({ method: "wallet_getCallsStatus", params: [sent.id] })) as { status?: number | string; receipts?: RawReceipt[] } | null;
      const code = typeof s?.status === "string" ? ({ PENDING: 100, CONFIRMED: 200 } as Record<string, number>)[s.status.toUpperCase()] ?? 100 : (s?.status ?? 100);
      if (code >= 200 && code < 300) {
        receipts = (s?.receipts ?? []).map(normalReceipt);
        status = receipts.length > 0 && receipts.every((r) => r.status === "success") ? "success" : "reverted";
        break;
      }
      if (code >= 500) {
        receipts = (s?.receipts ?? []).map(normalReceipt);
        status = "reverted";
        break;
      }
      if (code >= 400) throw new DryPowderError("CALLS_FAILED", `the wallet did not send batch ${sent.id} (status ${code})`);
      if (Date.now() > until) throw new DryPowderError("TIMEOUT", `batch ${sent.id} not mined within ${timeoutMs / 1000}s`);
      await sleep(pollMs);
    }
  } else {
    receipts = [];
    for (const hash of sent.hashes) receipts.push(await receiptOf(provider, hash, timeoutMs, pollMs));
    status = receipts.every((r) => r.status === "success") ? "success" : "reverted";
  }
  const targets = new Set(sent.targets.map((a) => a.toLowerCase()));
  const logs = receipts.flatMap((r) => r.logs).filter((l) => targets.has(l.address.toLowerCase()));
  // biome-ignore lint: RPC logs carry hex fields; decoding needs only topics and data
  const events = parseEventLogs({ abi: perpEngineAbi, logs: logs as any, eventName: ["OrderCreated", "OrderUpdated"] });
  const orderIds = [...new Set(events.map((e) => (e.args as { orderId: bigint }).orderId))];
  return { status, receipts, orderIds };
}

// ── Internals ──

type RawReceipt = { transactionHash: Hex; status: Hex | string | number; blockNumber: Hex | string | number | bigint; logs?: { address: Address; topics: Hex[]; data: Hex }[] };

function normalReceipt(r: RawReceipt): CallsReceipt {
  const ok = r.status === "0x1" || r.status === 1 || r.status === "success";
  const block = typeof r.blockNumber === "bigint" ? r.blockNumber : typeof r.blockNumber === "number" ? BigInt(r.blockNumber) : hexToBigInt(r.blockNumber as Hex);
  return { transactionHash: r.transactionHash, status: ok ? "success" : "reverted", blockNumber: block, logs: (r.logs ?? []).map((l) => ({ address: l.address, topics: l.topics, data: l.data })) };
}

async function receiptOf(provider: Eip1193Provider, hash: Hex, timeoutMs: number, pollMs: number): Promise<CallsReceipt> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const r = (await provider.request({ method: "eth_getTransactionReceipt", params: [hash] })) as RawReceipt | null;
    if (r) return normalReceipt(r);
    if (Date.now() > until) throw new DryPowderError("TIMEOUT", `${hash} not mined within ${timeoutMs / 1000}s`);
    await sleep(pollMs);
  }
}

async function atomicSupported(provider: Eip1193Provider, from: Address, chainHex: Hex): Promise<boolean> {
  let caps: Record<string, { atomic?: { status?: string }; atomicBatch?: { supported?: boolean } }> | null;
  try {
    caps = (await provider.request({ method: "wallet_getCapabilities", params: [from, [chainHex]] })) as typeof caps;
  } catch {
    return false; // no EIP-5792 here
  }
  // Capabilities for this chain, or (EIP-5792 v2) for every chain under 0x0.
  for (const key of [chainHex, "0x0"]) {
    const c = caps?.[key];
    if (!c) continue;
    if (c.atomic?.status === "supported" || c.atomic?.status === "ready") return true;
    if (c.atomicBatch?.supported === true) return true;
  }
  return false;
}

async function accountOf(provider: Eip1193Provider): Promise<Address> {
  let accounts = (await provider.request({ method: "eth_accounts" })) as string[] | null;
  if (!accounts?.length) accounts = (await provider.request({ method: "eth_requestAccounts" })) as string[] | null;
  const first = accounts?.[0];
  if (!first || !isAddress(first, { strict: false })) throw new DryPowderError("NO_ACCOUNT", "the wallet has no account connected");
  return getAddress(first);
}

async function ensureChain(provider: Eip1193Provider, chainId: number): Promise<void> {
  const current = async () => Number(BigInt((await provider.request({ method: "eth_chainId" })) as string));
  if ((await current()) === chainId) return;
  await provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId: numberToHex(chainId) }] });
  if ((await current()) !== chainId) throw new DryPowderError("WRONG_CHAIN", `the wallet is not on chain ${chainId}`);
}

const codeOf = (e: unknown): unknown => (e as { code?: unknown } | null)?.code;

function looksLikeVersionError(e: unknown): boolean {
  return codeOf(e) === -32602 || /version/i.test(String((e as Error | null)?.message ?? ""));
}

function approveCall(usdc: Address, engine: Address, amount: bigint): Call {
  return {
    to: usdc,
    data: encodeFunctionData({ abi: testUSDCAbi, functionName: "approve", args: [engine, amount] }),
    value: 0n,
    label: amount === maxUint256 ? "Allow Dry Powder to use your USDC" : `Allow Dry Powder to use ${usdText(amount)} USDC`,
  };
}

function addressOf(value: string, name: string): Address {
  if (typeof value !== "string" || !isAddress(value, { strict: false })) throw new DryPowderError("InvalidParam", `${name} is not an address: ${String(value)}`);
  return getAddress(value);
}

function read<T>(dp: DryPowder, address: Address, abi: typeof perpEngineAbi | typeof testUSDCAbi, functionName: string, args: readonly unknown[]): Promise<T> {
  // biome-ignore lint: one helper for a few reads of two contracts
  return dp.publicClient.readContract({ address, abi, functionName, args } as any) as Promise<T>;
}

const usdText = (x: bigint) => (Number(x) / 1e6).toFixed(2);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
