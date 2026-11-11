// A stand-in for the chain the operator talks to: the lens and engine reads it makes, simulation and estimation,
// and raw transactions, which it decodes (function, arguments, the price updates they carry, nonce, gas) and
// answers with receipts at once. Strict about nonces, so a test fails if two transactions ever share one.
import { decodeAbiParameters, decodeFunctionData, encodeAbiParameters, encodeEventTopics, keccak256, parseTransaction, recoverTransactionAddress, zeroHash } from "viem";
import { perpEngineAbi, publisherOracleAbi } from "../../src/abi.mjs";
import { FEEDS } from "../../src/feeds.mjs";
import { GUARD_ABI } from "../../src/guard.mjs";

const UPDATE_TYPES = ["bytes32", "int64", "uint64", "int32", "uint64", "bytes"].map((type) => ({ type }));
export const E18 = 10n ** 18n;
export const ADDR = {
  engine: "0x00000000000000000000000000000000000000e1",
  lens: "0x00000000000000000000000000000000000000e2",
  vault: "0x00000000000000000000000000000000000000e3",
  oracle: "0x00000000000000000000000000000000000000e4",
};
export const feed = (key) => FEEDS.find((f) => f.key === key);
export const usd = (x) => BigInt(Math.round(x * 1e6));
export const px18 = (x) => BigInt(Math.round(x * 1e8)) * 10n ** 10n;

/** A lens MarketView for a plain market on `key`'s feed. */
export function marketView({ symbol, key, turbo = false, maxLeverage = 1000, price }) {
  const f = feed(key);
  return {
    id: keccak256(new TextEncoder().encode(symbol)),
    market: { enabled: true, invert: false, maxLeverage, feeMode: turbo ? 1 : 0, lastFundingTime: 0n, expiry: 0n, feedId: f.id, quoteFeedId: zeroHash, maxOiPerSide: 10n ** 15n, skewScale: 10n ** 15n, longOi: 0n, shortOi: 0n, longUnits: 0n, shortUnits: 0n, longMargin: 0n, shortMargin: 0n, fundingIndex: 0n, settlementPrice: 0n, symbol },
    fundingRate: 0n,
    hasPrice: true,
    price: { mid: px18(price), bid: px18(price), ask: px18(price), publishTime: BigInt(Math.floor(Date.now() / 1000) - 5) },
  };
}

/** A lens PositionView; `minHold` (v3.3) holds its exits for that many seconds from `openedAt` (`holdUntil`). */
export function positionView({ market, trader, isLong = true, entry, margin, size, lp, openedAt = Math.floor(Date.now() / 1000) - 30, minHold = 0 }) {
  return {
    key: keccak256(encodeAbiParameters([{ type: "address" }, { type: "bytes32" }], [trader, market.id])),
    position: { margin: usd(margin), size: usd(size), entryPrice: px18(entry), isLong, priceId: market.id, trader, openedAt: BigInt(openedAt), tpOrderId: 0n, slOrderId: 0n, closeOrderId: 0n, minHold, entryFundingIndex: 0n },
    fundingOwed: 0n,
    liquidationPrice: px18(lp),
    holdUntil: BigInt(openedAt + minHold),
  };
}

export function orderOf({ id, market, trader, orderType, isLong = true, trigger, createdAt = Math.floor(Date.now() / 1000) - 10, takeProfit = 0, stopLoss = 0 }) {
  return { id: BigInt(id), trader, priceId: market.id, orderType, isLong, createdAt: BigInt(createdAt), expiresAt: 0n, margin: usd(10), size: usd(1_000), triggerPrice: px18(trigger), takeProfit: takeProfit ? px18(takeProfit) : 0n, stopLoss: stopLoss ? px18(stopLoss) : 0n, feeBudget: 0n, executionFee: 0n };
}

export function fakeChain({ markets = [], positions = [], orders = [], prices = {} } = {}) {
  // `nonces` and `balances` map a lower-case address to its next nonce (default 0) and native balance (1,000).
  const st = { markets, positions, orders, sent: [], nonces: new Map(), block: 100n, prices: new Map(), receipts: new Map(), logs: [], reject: null, onSend: null, liquidatable: () => true, balances: new Map(), gasPrice: 21_000_000_000n };
  const now = () => Math.floor(Date.now() / 1000);
  for (const [key, { price, publishTime = now() }] of Object.entries(prices)) {
    const f = feed(key);
    st.prices.set(f.id.toLowerCase(), { price: BigInt(Math.round(price * 10 ** -f.expo)), conf: 1n, expo: f.expo, publishTime: BigInt(publishTime) });
  }
  const check = (p) => {
    const why = st.reject?.(p.functionName, p.args);
    if (why) {
      const e = new Error(`reverted: ${why}`);
      e.data = { errorName: why };
      throw e;
    }
  };
  const pub = {
    async getBlock() {
      return { number: st.block, timestamp: BigInt(now()), baseFeePerGas: 1_000_000_000n };
    },
    async getLogs() {
      return st.logs.splice(0);
    },
    async readContract({ functionName, args }) {
      switch (functionName) {
        case "getMarkets":
          return st.markets;
        case "positionCount":
          return BigInt(st.positions.length);
        case "orderCount":
          return BigInt(st.orders.length);
        case "getPositions":
          return st.positions.slice(Number(args[0]), Number(args[0] + args[1]));
        case "getOrders": {
          const page = st.orders.slice(Number(args[0]), Number(args[0] + args[1]));
          return [page.map((o) => o.id), page.map(({ id, ...o }) => o)];
        }
        case "getPriceUnsafe": {
          const p = st.prices.get(args[0].toLowerCase());
          if (!p) throw new Error("PriceFeedNotFound");
          return p;
        }
        case "maxConfBps":
          return 50n;
        case "maxPriceAge":
          return 10n;
        case "lastEpochTime":
          return BigInt(now());
        case "epochLength":
          return 10n ** 9n;
        default:
          throw new Error(`fake chain: no ${functionName}`);
      }
    },
    async simulateContract(p) {
      check(p);
      return { request: p };
    },
    async estimateContractGas(p) {
      check(p);
      return 100_000n;
    },
    async getTransactionCount({ address }) {
      return st.nonces.get(address.toLowerCase()) ?? 0;
    },
    async sendRawTransaction({ serializedTransaction }) {
      const tx = parseTransaction(serializedTransaction);
      const from = (await recoverTransactionAddress({ serializedTransaction })).toLowerCase();
      // viem leaves nonce 0 (RLP-empty) undefined.
      tx.nonce ??= 0;
      const next = st.nonces.get(from) ?? 0;
      if (tx.nonce !== next) throw new Error(`nonce too low: next nonce ${next}, tx nonce ${tx.nonce}`);
      st.nonces.set(from, next + 1);
      st.block += 1n;
      const hash = keccak256(serializedTransaction);
      if (!tx.data || tx.data === "0x") {
        // A plain transfer (a gas top-up).
        const rec = { functionName: "transfer", from, to: tx.to, value: tx.value ?? 0n, nonce: tx.nonce, at: Date.now(), updates: [] };
        st.sent.push(rec);
        st.receipts.set(hash, { status: "success", gasUsed: 21_000n, effectiveGasPrice: st.gasPrice, logs: [], blockNumber: st.block, transactionHash: hash });
        st.onSend?.(rec);
        return hash;
      }
      const abi = tx.to.toLowerCase() === ADDR.oracle ? publisherOracleAbi : [...perpEngineAbi, ...GUARD_ABI];
      const { functionName, args } = decodeFunctionData({ abi, data: tx.data });
      const rec = { functionName, args, from, nonce: tx.nonce, at: Date.now(), gas: tx.gas, maxFeePerGas: tx.maxFeePerGas, maxPriorityFeePerGas: tx.maxPriorityFeePerGas ?? 0n, updates: [] };
      const carried = functionName === "updatePriceFeeds" ? args[0] : ["liquidateBatch", "executeOrder", "settleMarket"].includes(functionName) ? args[1] : [];
      for (const u of carried) {
        const [id, price, conf, expo, publishTime] = decodeAbiParameters(UPDATE_TYPES, u);
        const f = FEEDS.find((x) => x.id.toLowerCase() === id.toLowerCase());
        rec.updates.push({ key: f.key, price: Number(price) * 10 ** expo, publishTime: Number(publishTime) });
        const cur = st.prices.get(id.toLowerCase());
        if (!cur || publishTime > cur.publishTime) st.prices.set(id.toLowerCase(), { price, conf, expo, publishTime });
      }
      const logs = [];
      // As the engine does: an executed order and a liquidated position are gone.
      if (functionName === "executeOrder") st.orders = st.orders.filter((o) => o.id !== args[0]);
      if (functionName === "liquidateBatch") {
        for (const key of args[0]) {
          if (!st.liquidatable(key)) continue;
          st.positions = st.positions.filter((v) => v.key !== key);
          const topics = encodeEventTopics({ abi: perpEngineAbi, eventName: "PositionLiquidated", args: { key, trader: "0x0000000000000000000000000000000000000001", liquidator: "0x0000000000000000000000000000000000000002" } });
          const data = encodeAbiParameters(["bytes32", "uint256", "uint256", "uint256", "uint256"].map((type) => ({ type })), [zeroHash, 1n, 1n, 1n, 1n]);
          logs.push({ address: ADDR.engine, topics, data, blockNumber: st.block, logIndex: logs.length, transactionHash: hash, transactionIndex: 0, blockHash: zeroHash, removed: false });
        }
      }
      st.sent.push(rec);
      st.receipts.set(hash, { status: "success", gasUsed: 90_000n, effectiveGasPrice: st.gasPrice, logs, blockNumber: st.block, transactionHash: hash });
      st.onSend?.(rec);
      return hash;
    },
    async getTransactionReceipt({ hash }) {
      const r = st.receipts.get(hash);
      if (!r) throw new Error("receipt not found");
      return r;
    },
    async getBalance({ address }) {
      return st.balances.get(address.toLowerCase()) ?? 10n ** 21n;
    },
  };
  return { pub, st };
}
