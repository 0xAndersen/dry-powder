// Unit tests for the wallet-facing calls (src/wallet.ts): each bundle is decoded back into its functions and checked
// field by field (the order, its escrow, the referral, a skipped approval), and sendCalls / waitForCalls run against
// fake EIP-1193 wallets with and without atomic batches. No network: the client's reads are stubbed.
import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeFunctionData, encodeAbiParameters, encodeEventTopics, getAddress, maxUint256, zeroAddress } from "viem";
import { DryPowder, DryPowderError, buildCancelCalls, buildCloseCalls, buildOpenCalls, liquidationPrice, perpEngineAbi, price, sendCalls, testUSDCAbi, usd, waitForCalls } from "../dist/index.js";

const TRADER = "0x00000000000000000000000000000000000000aa";
const BUILDER = "0x00000000000000000000000000000000000000bb";
const OTHER = "0x00000000000000000000000000000000000000cc";
const DEPLOYMENT = { chainId: 31337, rpcUrl: "http://127.0.0.1:1", engine: `0x${"e".repeat(40)}`, lens: `0x${"f".repeat(40)}`, vault: `0x${"a".repeat(40)}`, token: `0x${"b".repeat(40)}`, usdc: `0x${"c".repeat(40)}` };
const ENGINE = DEPLOYMENT.engine;
const USDC = DEPLOYMENT.usdc;
const id = (n) => `0x${n.repeat(64)}`;
const BTC = id("1");
const TURBO = id("2");
const PX = { mid: price(100_000), bid: price(99_990), ask: price(100_010), publishTime: 999n };
const EXEC = usd(0.1);
const same = (a, b) => assert.equal(String(a).toLowerCase(), String(b).toLowerCase());

/** A read-only client whose chain reads come from `state`. */
async function client(state = {}) {
  const s = { referrer: zeroAddress, allowance: 0n, balance: usd(1_000), positions: [], orders: [], ...state };
  const market = (symbol, feeMode, maxLeverage) => ({ symbol, feeMode, maxLeverage, enabled: true, invert: false, expiry: 0n, quoteFeedId: id("0"), settlementPrice: 0n, longOi: 0n, shortOi: 0n, maxOiPerSide: usd(1e9) });
  const reads = {
    getMarkets: () => [
      { id: BTC, market: market("BTC-USD", 0, 1000), fundingRate: 0n, hasPrice: true, price: PX },
      { id: TURBO, market: market("BTC-USD-TURBO", 1, 1000), fundingRate: 0n, hasPrice: true, price: PX },
    ],
    getTraderPositions: () => s.positions,
    getTraderOrders: () => [s.orders.map((o) => o.id), s.orders.map((o) => o.order)],
    quoteOpenFee: ([market, size, , margin]) => (market === TURBO ? 0n : [(size * 5n) / 10_000n, margin / 10n].reduce((a, b) => (a < b ? a : b))),
    executionFee: () => EXEC,
    minMargin: () => usd(5),
    maxProfitMultiple: () => 10n,
    baseFeeBps: () => 5n,
    maxSkewFeeBps: () => 10n,
    profitShareBps: () => 2000n,
    referralDiscountBps: () => 500n,
    referralShareBps: () => 1000n,
    referrerOf: () => s.referrer,
    allowance: ([owner, spender]) => {
      same(owner, TRADER);
      same(spender, ENGINE);
      return s.allowance;
    },
    balanceOf: () => s.balance,
  };
  const dp = await DryPowder.connect({ deployment: DEPLOYMENT });
  dp.publicClient.readContract = async ({ functionName, args, address }) => {
    if (!reads[functionName]) throw new Error(`unstubbed read ${functionName}`);
    if (["allowance", "balanceOf"].includes(functionName)) same(address, USDC);
    return reads[functionName](args ?? []);
  };
  dp.publicClient.getBlock = async () => ({ timestamp: 1_000_000n, baseFeePerGas: 20n * 10n ** 9n });
  return dp;
}

const engineCall = (call) => {
  same(call.to, ENGINE);
  assert.equal(call.value, 0n);
  return decodeFunctionData({ abi: perpEngineAbi, data: call.data });
};
const tokenCall = (call) => {
  same(call.to, USDC);
  assert.equal(call.value, 0n);
  return decodeFunctionData({ abi: testUSDCAbi, data: call.data });
};
const position = (marketId, isLong, size, margin, closeOrderId = 0) => ({
  position: { trader: TRADER, priceId: marketId, isLong, size, margin, entryPrice: price(100_000), entryFundingIndex: 0n, openedAt: 900n, tpOrderId: 0, slOrderId: 0, closeOrderId },
  fundingOwed: 0n,
  liquidationPrice: 0n,
});

test("open on a Standard market: approval of exactly the escrow, the referrer, then the order with its brackets", async () => {
  const dp = await client();
  const stopLoss = price(95_000);
  const { calls, quote } = await buildOpenCalls(dp, { trader: TRADER, market: "BTC-USD", isLong: true, margin: usd(100), leverage: 10, stopLoss, referrer: BUILDER });
  assert.equal(calls.length, 3);

  // Margin, the open fee budget (15 bp of 1,000, under the 10% margin cap) and two keeper fees (order and stop).
  const escrow = usd(100) + usd(1.5) + 2n * EXEC;
  assert.equal(quote.required, escrow);
  const approve = tokenCall(calls[0]);
  assert.equal(approve.functionName, "approve");
  same(approve.args[0], ENGINE);
  assert.equal(approve.args[1], escrow, "exactly what the order escrows");

  const referral = engineCall(calls[1]);
  assert.equal(referral.functionName, "setReferrer");
  same(referral.args[0], BUILDER);

  const order = engineCall(calls[2]);
  assert.equal(order.functionName, "createLimitOrder");
  assert.deepEqual(order.args[0], {
    priceId: BTC,
    isLong: true,
    margin: usd(100),
    size: usd(1_000),
    triggerPrice: (PX.ask * 10_050n) / 10_000n,
    takeProfit: 0n,
    stopLoss,
    stopEntry: false,
  });
  assert.equal(quote.referred, true, "quoted as referred: the bundle sets the referrer before the fill");
  assert.equal(quote.openFee, usd(0.5) - usd(0.025), "5% off the 0.50 open fee");
  assert.match(calls[2].label, /Long BTC-USD at 10x with 100\.00 USDC/);
});

test("the approval is skipped when the allowance covers the escrow, and the referral when one is set", async () => {
  const intent = { trader: TRADER, market: "BTC", isLong: false, margin: usd(50), leverage: 20, referrer: BUILDER };
  const escrow = usd(50) + usd(1.5) + EXEC;
  // Allowance exactly the escrow, referrer already someone else: just the order.
  let { calls, quote } = await buildOpenCalls(await client({ allowance: escrow, referrer: OTHER }), intent);
  assert.equal(calls.length, 1);
  const order = engineCall(calls[0]);
  assert.equal(order.functionName, "createLimitOrder");
  assert.equal(order.args[0].isLong, false);
  assert.equal(order.args[0].triggerPrice, (PX.bid * 9_950n) / 10_000n, "a short's bound sits below the bid");
  assert.equal(quote.referred, true, "already referred (by someone else)");
  // One unit short: the approval comes back; unlimited when asked.
  ({ calls } = await buildOpenCalls(await client({ allowance: escrow - 1n, referrer: OTHER }), intent));
  assert.equal(calls.length, 2);
  assert.equal(tokenCall(calls[0]).args[1], escrow);
  ({ calls } = await buildOpenCalls(await client({ allowance: 0n, referrer: OTHER }), { ...intent, approve: "unlimited" }));
  assert.equal(tokenCall(calls[0]).args[1], maxUint256);
  // No referrer given: no referral, and the quote is not discounted.
  ({ calls, quote } = await buildOpenCalls(await client({ allowance: maxUint256 }), { ...intent, referrer: undefined }));
  assert.equal(calls.length, 1);
  assert.equal(quote.referred, false);
  assert.equal(quote.openFee, usd(0.5));
});

test("Turbo: the escrow is margin plus keeper fees, the order is good until its expiry, and a trader is never its own referrer", async () => {
  const dp = await client();
  const stopLoss = (PX.mid * 99_970n) / 100_000n; // 0.03%: inside the 0.09% liquidation distance at 1000x
  const { calls, quote } = await buildOpenCalls(dp, { trader: TRADER, market: "BTC-TURBO", isLong: true, margin: usd(10), leverage: 1000, stopLoss, expiresIn: 30, referrer: getAddress(TRADER) });
  assert.equal(calls.length, 2, "approval and order; no self-referral");
  assert.equal(quote.required, usd(10) + 2n * EXEC, "no fee budget in an Upside market");
  assert.equal(tokenCall(calls[0]).args[1], quote.required);
  const order = engineCall(calls[1]);
  assert.equal(order.functionName, "createLimitOrderUntil");
  assert.equal(order.args[1], 1_000_030n, "30 s of chain time");
  assert.equal(order.args[0].priceId, TURBO);
  assert.equal(order.args[0].size, usd(10_000));
  assert.equal(order.args[0].stopLoss, stopLoss);
  assert.equal(quote.referred, false);
  assert.equal(quote.openFee, 0n);
  assert.equal(quote.risk.liquidationPrice, liquidationPrice(PX.mid, usd(10), usd(10_000), true));
});

test("refusals before anything is signed: not enough collateral, a stop past liquidation, the other side held, a bad address", async () => {
  const intent = { trader: TRADER, market: "BTC-TURBO", isLong: true, margin: usd(10), leverage: 1000 };
  await assert.rejects(buildOpenCalls(await client({ balance: usd(10) }), intent), (e) => e instanceof DryPowderError && e.code === "ERC20InsufficientBalance");
  const { calls } = await buildOpenCalls(await client({ balance: usd(10) }), { ...intent, checkBalance: false });
  assert.equal(calls.length, 2);
  await assert.rejects(buildOpenCalls(await client(), { ...intent, stopLoss: price(99_000) }), (e) => e.code === "STOP_PAST_LIQUIDATION");
  await assert.rejects(buildOpenCalls(await client({ positions: [position(TURBO, false, usd(1_000), usd(10))] }), intent), (e) => e.code === "PositionExists");
  await assert.rejects(buildOpenCalls(await client(), { ...intent, trader: "0x1234" }), (e) => e.code === "InvalidParam");
  await assert.rejects(buildOpenCalls(await client(), { ...intent, leverage: 2000 }), (e) => e.code === "LeverageOutOfRange");
});

test("close: a keeper Close order with its fee approved when new, free to move, part of it, or direct where allowed", async () => {
  // Turbo, no close order yet, no allowance: approve one keeper fee, then the Close order (type 3) for everything.
  let dp = await client({ positions: [position(TURBO, true, usd(10_000), usd(10))] });
  let out = await buildCloseCalls(dp, { trader: TRADER, market: "BTC-USD-TURBO" });
  assert.equal(out.viaKeeper, true);
  assert.equal(out.calls.length, 2);
  assert.equal(tokenCall(out.calls[0]).args[1], EXEC);
  let close = engineCall(out.calls[1]);
  assert.equal(close.functionName, "setTriggerOrder");
  assert.deepEqual(close.args, [TURBO, 3, (PX.bid * 9_950n) / 10_000n, 0n]);
  await assert.rejects(buildCloseCalls(dp, { trader: TRADER, market: "BTC-USD-TURBO", direct: true }), (e) => e.code === "OrdersOnly");

  // A close order already on the book is moved for free: no approval.
  dp = await client({ positions: [position(TURBO, true, usd(10_000), usd(10), 7)] });
  out = await buildCloseCalls(dp, { trader: TRADER, market: "BTC-USD-TURBO", fraction: 0.5 });
  assert.equal(out.calls.length, 1);
  close = engineCall(out.calls[0]);
  assert.equal(close.args[3], usd(5_000), "half the notional");

  // A short at 10x on a Standard market may close directly: bound above the ask.
  dp = await client({ positions: [position(BTC, false, usd(1_000), usd(100))], allowance: maxUint256 });
  out = await buildCloseCalls(dp, { trader: TRADER, market: "BTC", direct: true, slippageBps: 20 });
  assert.equal(out.viaKeeper, false);
  close = engineCall(out.calls[0]);
  assert.equal(close.functionName, "closePosition");
  assert.deepEqual(close.args, [BTC, 0n, (PX.ask * 10_020n) / 10_000n, []]);
  await assert.rejects(buildCloseCalls(await client(), { trader: TRADER, market: "BTC" }), (e) => e.code === "PositionNotFound");
});

test("cancel: one call per order, all of them or the ones named, never someone else's", async () => {
  const order = (marketId) => ({ priceId: marketId, orderType: 0, isLong: true, size: usd(100), margin: usd(10), triggerPrice: PX.mid, executionFee: EXEC, takeProfit: 0n, stopLoss: 0n, feeBudget: 0n, createdAt: 1n, expiresAt: 0n });
  const dp = await client({ orders: [{ id: 3n, order: order(BTC) }, { id: 5n, order: order(TURBO) }] });
  let out = await buildCancelCalls(dp, { trader: TRADER });
  assert.deepEqual(out.calls.map((c) => engineCall(c).args[0]), [3n, 5n]);
  out = await buildCancelCalls(dp, { trader: TRADER, market: "BTC-USD-TURBO" });
  assert.deepEqual(out.calls.map((c) => engineCall(c).args[0]), [5n]);
  out = await buildCancelCalls(dp, { trader: TRADER, orderIds: [5n] });
  assert.equal(engineCall(out.calls[0]).functionName, "cancelOrder");
  await assert.rejects(buildCancelCalls(dp, { trader: TRADER, orderIds: [9n] }), (e) => e.code === "OrderNotFound");
});

// ── Sending through fake wallets ──

const CALLS = [
  { to: USDC, data: "0x095ea7b3", value: 0n, label: "approve" },
  { to: ENGINE, data: "0xabcdef01", value: 5n, label: "order" },
];

function orderCreatedLog(orderId, address = ENGINE) {
  const topics = encodeEventTopics({ abi: perpEngineAbi, eventName: "OrderCreated", args: { orderId, trader: TRADER, priceId: BTC } });
  const data = encodeAbiParameters([{ type: "uint8" }, { type: "bool" }, { type: "uint256" }, { type: "uint256" }, { type: "uint256" }], [0, true, PX.ask, usd(10), usd(100)]);
  return { address, topics, data };
}

/** An EIP-1193 wallet that records every request and answers from `handlers`. */
function wallet(handlers) {
  const log = [];
  return {
    log,
    async request({ method, params }) {
      log.push({ method, params });
      const h = handlers[method];
      if (!h) throw Object.assign(new Error(`${method} is not supported`), { code: 4200 });
      return h(params, log);
    },
  };
}

test("sendCalls: one atomic wallet_sendCalls where the wallet offers it; waitForCalls reads the order from the receipts", async () => {
  let polls = 0;
  const w = wallet({
    eth_accounts: () => [TRADER],
    wallet_getCapabilities: ([from, chains]) => {
      same(from, TRADER);
      assert.deepEqual(chains, ["0x7a69"]);
      return { "0x7a69": { atomic: { status: "ready" } } };
    },
    wallet_sendCalls: () => ({ id: "batch-1" }),
    wallet_getCallsStatus: () =>
      ++polls < 2
        ? { status: 100 }
        : { status: 200, receipts: [{ transactionHash: `0x${"9".repeat(64)}`, status: "0x1", blockNumber: "0x10", logs: [orderCreatedLog(42n), orderCreatedLog(66n, OTHER)] }] },
  });
  const sent = await sendCalls(w, CALLS, { chainId: 31337 });
  assert.equal(sent.atomic, true);
  assert.equal(sent.id, "batch-1");
  const request = w.log.find((r) => r.method === "wallet_sendCalls").params[0];
  assert.equal(request.version, "2.0.0");
  assert.equal(request.chainId, "0x7a69");
  assert.equal(request.atomicRequired, true);
  same(request.from, TRADER);
  assert.deepEqual(request.calls, [
    { to: USDC, data: "0x095ea7b3", value: "0x0" },
    { to: ENGINE, data: "0xabcdef01", value: "0x5" },
  ], "values in hex, labels left out");
  assert.equal(w.log.some((r) => r.method === "eth_sendTransaction"), false);

  const result = await waitForCalls(w, sent, { pollMs: 1 });
  assert.equal(result.status, "success");
  assert.equal(result.receipts[0].blockNumber, 16n);
  assert.deepEqual(result.orderIds, [42n], "only events from the contracts the calls went to");
});

test("sendCalls: without atomic batches, one transaction at a time on the right chain, each mined before the next", async () => {
  let chain = "0x1";
  const mined = new Set();
  const w = wallet({
    eth_accounts: () => [],
    eth_requestAccounts: () => [TRADER],
    eth_chainId: () => chain,
    wallet_switchEthereumChain: ([{ chainId }]) => {
      chain = chainId;
      return null;
    },
    eth_sendTransaction: ([tx], log) => {
      assert.equal(chain, "0x7a69", "never sent on another chain");
      const sentBefore = log.filter((r) => r.method === "eth_sendTransaction").length - 1;
      if (sentBefore > 0) assert.ok(mined.has(`0x${String(sentBefore).repeat(64)}`), "the previous transaction was mined first");
      same(tx.from, TRADER);
      return `0x${String(sentBefore + 1).repeat(64)}`;
    },
    eth_getTransactionReceipt: ([hash]) => {
      if (!mined.has(hash)) {
        mined.add(hash);
        return null; // not yet: polled again
      }
      return { transactionHash: hash, status: "0x1", blockNumber: "0x2", logs: hash.startsWith("0x2") ? [orderCreatedLog(7n)] : [] };
    },
  });
  const sent = await sendCalls(w, CALLS, { chainId: 31337, pollMs: 1 });
  assert.equal(sent.atomic, false);
  assert.equal(sent.hashes.length, 2);
  assert.equal(sent.id, sent.hashes[1]);
  const txs = w.log.filter((r) => r.method === "eth_sendTransaction").map((r) => r.params[0]);
  assert.deepEqual(txs.map(({ to, data, value }) => ({ to, data, value })), [
    { to: USDC, data: "0x095ea7b3", value: "0x0" },
    { to: ENGINE, data: "0xabcdef01", value: "0x5" },
  ]);
  const result = await waitForCalls(w, sent, { pollMs: 1 });
  assert.equal(result.status, "success");
  assert.deepEqual(result.orderIds, [7n]);
});

test("sendCalls stops at a reverted call, refuses an empty bundle, and speaks EIP-5792 v1", async () => {
  const reverted = wallet({
    eth_accounts: () => [TRADER],
    eth_chainId: () => "0x7a69",
    eth_sendTransaction: () => `0x${"1".repeat(64)}`,
    eth_getTransactionReceipt: ([hash]) => ({ transactionHash: hash, status: "0x0", blockNumber: "0x2", logs: [] }),
  });
  await assert.rejects(sendCalls(reverted, CALLS, { chainId: 31337, pollMs: 1 }), (e) => e instanceof DryPowderError && e.code === "REVERTED" && /call 1 of 2 \(approve\)/.test(e.message));
  assert.equal(reverted.log.filter((r) => r.method === "eth_sendTransaction").length, 1, "the order was never sent");
  await assert.rejects(sendCalls(reverted, [], { chainId: 31337 }), (e) => e.code === "BAD_ARGUMENTS");

  const v1 = wallet({
    eth_accounts: () => [TRADER],
    wallet_getCapabilities: () => ({ "0x7a69": { atomicBatch: { supported: true } } }),
    wallet_sendCalls: ([p]) => {
      if (p.version !== "1.0") throw Object.assign(new Error("unsupported version"), { code: -32602 });
      assert.equal(p.atomicRequired, undefined);
      return "0xbatch";
    },
    wallet_getCallsStatus: () => ({ status: "CONFIRMED", receipts: [{ transactionHash: `0x${"3".repeat(64)}`, status: "0x1", blockNumber: "0x3", logs: [] }] }),
  });
  const sent = await sendCalls(v1, CALLS, { chainId: 31337 });
  assert.equal(sent.id, "0xbatch");
  assert.equal((await waitForCalls(v1, sent, { pollMs: 1 })).status, "success");

  const gaveUp = wallet({ eth_accounts: () => [TRADER], wallet_getCapabilities: () => ({ "0x0": { atomic: { status: "supported" } } }), wallet_sendCalls: () => ({ id: "b" }), wallet_getCallsStatus: () => ({ status: 400 }) });
  await assert.rejects(waitForCalls(gaveUp, await sendCalls(gaveUp, CALLS, { chainId: 31337 }), { pollMs: 1 }), (e) => e.code === "CALLS_FAILED");
});
