#!/usr/bin/env node
// Solvency snapshot: can the house vault pay every winner? One block of view calls on the vault, the engine, its lens
// and the oracle, and the same arithmetic as the app's /solvency page (frontend/src/lib/solvency.ts mirrors
// computeSolvency below; frontend/test/solvency.test.mjs checks that the two agree). The keeper workflow writes it to
// status/solvency.json on the repository's `status` branch every 5 minutes, next to keeper.json and stats.json
// (.github/scripts/keeper-status.sh). docs/solvency.md describes every figure.
//
//   DEPLOYMENT=../deployments/arc-testnet.json SOLVENCY_FILE=solvency.json node src/solvency.mjs
//
// Environment: DEPLOYMENT (deployment JSON with engine, lens, vault, chainId, rpcUrl), SOLVENCY_FILE (default
// ./solvency.json), RPC_URL / RPC_URLS, CHAIN_ID, PERP_ENGINE_ADDRESS, ENGINE_LENS_ADDRESS, HOUSE_VAULT_ADDRESS, BLOCK
// (read at this block instead of the latest), KEEPER_HEALTH (the keeper's /health JSON, as in status/keeper.json, to
// include its heartbeat), MAX_SECONDS (default 60). The file is replaced only after a complete read: a run that fails or
// runs out of time exits non-zero and leaves the previous snapshot in place.
//
// Amounts are collateral micro-units (6 decimals) and prices 18 decimals: bigints in memory, decimal strings in the
// file. What is computed:
//   assets          HouseVault.totalHouseBalance(), the realised balance: the vault pays a winner min(profit, it).
//   worst case      a position wins at most maxProfitMultiple (10x) its margin, so a side of a market can win at most
//                   10x its margin sum (Market.longMargin, .shortMargin). `noOffsets` adds both sides of every market:
//                   every open position at its cap at once, no loser paying in. `net` takes, per market, the worse of
//                   two prices: where the longs together reach their cap, and where the shorts do (or the price falls
//                   to zero when they cannot); at that price the other side is marked from its units and bounded as
//                   the engine bounds it (it loses at most its margin). The markets are added up independently.
//   coverage        assets / worst case, in basis points, rounded down.
//   current prices  each market's book marked from long/short units at its price and bounded per side, as
//                   PerpEngineExt.unrealizedTraderPnl() does; the vault's NAV (totalAssets) and marked value.
//   exposure        open interest, exposure (per side min(open interest, margin x cap)) against the vault cap
//                   (totalAssets x maxOiToNavBps), the net exposure and the withdrawal reserve it implies.
//   reserved        order escrow, position margin and deferred payments held by the engine; staker yield and the
//                   withdrawal reserve in the vault; both contracts' token balances against those books.
//   liveness        the oracle's publish time per feed at the block, and the keeper's last tick.
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { decodeFunctionResult, encodeFunctionData } from "viem";
import { engineLensAbi, houseVaultAbi, perpEngineAbi } from "./abi.mjs";
import { ARC_TESTNET_RPCS, makeRpc } from "./indexer.mjs";

export const SCHEMA = 1;
export const BPS = 10_000n;
/** PositionMath.UNIT_PRECISION: units are size * 1e36 / entry price. */
export const UNIT_PRECISION = 10n ** 36n;
/** Open orders read per EngineLens.getOrders call. */
export const ORDER_PAGE = 500;
const ZERO32 = `0x${"0".repeat(64)}`;

/** Where each figure comes from. The /solvency page names the same contract and view next to each one. */
export const SOURCES = {
  assets: "HouseVault.totalHouseBalance()",
  nav: "HouseVault.totalAssets()",
  marked: "HouseVault.markedValue()",
  entry: "HouseVault.entryValue()",
  stakerYield: "HouseVault.pendingStakerYield()",
  freeLiquidity: "HouseVault.freeLiquidity()",
  shortfall: "HouseVault.totalShortfall()",
  vaultBalance: "USDC.balanceOf(vault), USDC = PerpEngine.usdc()",
  maxProfitMultiple: "PerpEngine.maxProfitMultiple()",
  totalOpenInterest: "PerpEngine.totalOpenInterest()",
  totalExposure: "PerpEngine.totalExposure()",
  maxOiToNavBps: "PerpEngine.maxOiToNavBps()",
  reservedLiquidity: "PerpEngine.reservedLiquidity()",
  engineTraderPnl: "PerpEngine.unrealizedTraderPnl()",
  claimable: "PerpEngine.totalClaimable()",
  engineBalance: "USDC.balanceOf(engine)",
  markets: "EngineLens.getMarkets(): market.longOi, shortOi, longUnits, shortUnits, longMargin, shortMargin; price.mid",
  orders: "EngineLens.getOrders(offset, limit)",
  feeds: "Oracle.getPriceUnsafe(feedId).publishTime, Oracle = PerpEngine.pyth()",
};

// Minimal ABIs for the collateral token and the oracle the engine reads (Pyth's interface; the testnet
// PublisherOracle has the same call).
const erc20Abi = [
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ name: "account", type: "address" }], outputs: [{ name: "", type: "uint256" }] },
];
const oracleAbi = [
  {
    type: "function",
    name: "getPriceUnsafe",
    stateMutability: "view",
    inputs: [{ name: "id", type: "bytes32" }],
    outputs: [
      {
        name: "price",
        type: "tuple",
        components: [
          { name: "price", type: "int64" },
          { name: "conf", type: "uint64" },
          { name: "expo", type: "int32" },
          { name: "publishTime", type: "uint256" },
        ],
      },
    ],
  },
];

// ─────────────────────────────── Arithmetic ───────────────────────────────

const min = (a, b) => (a < b ? a : b);
const max = (a, b) => (a > b ? a : b);
const absDiff = (a, b) => (a > b ? a - b : b - a);
/** Rounds up; `a` >= 0, `b` > 0. */
const ceilDiv = (a, b) => (a === 0n ? 0n : (a - 1n) / b + 1n);

/** PerpEngineExt._bound: a side's PnL held between losing all of its margin and winning its capped profit. */
export function bound(pnl, margin, multiple) {
  const low = -margin;
  const high = margin * multiple;
  return pnl < low ? low : pnl > high ? high : pnl;
}

/** OrderType.LimitOpen and OrderType.StopOpen: orders that escrow margin and open a position. */
export const isOpenOrder = (orderType) => orderType === 0 || orderType === 4;

/**
 * What an open order holds in the engine: an open order its margin, fee budget and one execution fee for itself and
 * each bracket (PerpEngineBase._createLimitOrder); a take-profit, stop-loss or close order its execution fee.
 */
export function orderEscrow(o) {
  if (!isOpenOrder(Number(o.orderType))) return o.executionFee;
  const brackets = (o.takeProfit !== 0n ? 1n : 0n) + (o.stopLoss !== 0n ? 1n : 0n);
  return o.margin + o.feeBudget + (1n + brackets) * o.executionFee;
}

/** Coverage in basis points (assets / owed, rounded down); null when nothing can be owed. */
export const coverageBps = (assets, owed) => (owed > 0n ? (assets * BPS) / owed : null);

/** One market's worst case, book at its current price, and exposure. */
export function marketSolvency(m, multiple) {
  const longCap = m.longMargin * multiple;
  const shortCap = m.shortMargin * multiple;
  const longExposure = min(m.longOi, longCap);
  const shortExposure = min(m.shortOi, shortCap);
  const settled = m.settlementPrice !== 0n;
  // The engine marks with the settlement price once a dated market has settled, otherwise with the oracle's last price.
  const markPrice = settled ? m.settlementPrice : m.mid > 0n ? m.mid : null;
  const open = m.longOi !== 0n || m.shortOi !== 0n;

  let longPnl = null;
  let shortPnl = null;
  if (!open) {
    longPnl = 0n;
    shortPnl = 0n;
  } else if (markPrice !== null) {
    longPnl = bound((m.longUnits * markPrice) / UNIT_PRECISION - m.longOi, m.longMargin, multiple);
    shortPnl = bound(m.shortOi - (m.shortUnits * markPrice) / UNIT_PRECISION, m.shortMargin, multiple);
  }

  // The vault's net liability at one price is the longs' bounded PnL plus the shorts'. The first rises with the price
  // until the longs reach their cap; the second falls from the shorts' cap (or their whole notional) as it rises.
  // Their sum is greatest where one side reaches its cap, so those two prices are the worst cases. The losing side
  // is valued in the vault's disfavour: rounded so it loses as little as possible.
  let worstNet = 0n;
  let worstSide = null;
  let worstPrice = null;
  if (m.longOi > 0n) {
    let owed = longCap;
    let price = null;
    if (m.longUnits > 0n) {
      const reach = m.longOi + longCap; // the longs' value at their cap
      price = ceilDiv(reach * UNIT_PRECISION, m.longUnits);
      const shorts = m.shortOi > 0n ? bound(m.shortOi - (m.shortUnits * reach) / m.longUnits, m.shortMargin, multiple) : 0n;
      owed = longCap + shorts;
    }
    worstNet = owed;
    worstSide = "long";
    worstPrice = price;
  }
  if (m.shortOi > 0n) {
    let owed = shortCap;
    let price = null;
    if (m.shortUnits > 0n) {
      if (m.shortOi > shortCap) {
        const reach = m.shortOi - shortCap; // the shorts' value at their cap
        price = (reach * UNIT_PRECISION) / m.shortUnits;
        const longs = m.longOi > 0n ? bound(ceilDiv(m.longUnits * reach, m.shortUnits) - m.longOi, m.longMargin, multiple) : 0n;
        owed = shortCap + longs;
      } else {
        // Below 10x the shorts cannot reach the cap: the most they win is their notional, as the price falls to zero.
        price = 0n;
        owed = m.shortOi + (m.longOi > 0n ? bound(-m.longOi, m.longMargin, multiple) : 0n);
      }
    }
    if (worstSide === null || owed > worstNet) {
      worstNet = owed;
      worstSide = "short";
      worstPrice = price;
    }
  }

  return {
    id: m.id,
    symbol: m.symbol,
    settled,
    longOi: m.longOi,
    shortOi: m.shortOi,
    longMargin: m.longMargin,
    shortMargin: m.shortMargin,
    longCap,
    shortCap,
    worstNoOffsets: longCap + shortCap,
    worstNet,
    worstSide,
    worstPrice,
    markPrice,
    longPnl,
    shortPnl,
    pnl: longPnl === null || shortPnl === null ? null : longPnl + shortPnl,
    longExposure,
    shortExposure,
    netExposure: absDiff(longExposure, shortExposure),
    sideCapUsedBps: m.maxOiPerSide > 0n ? (max(m.longOi, m.shortOi) * BPS) / m.maxOiPerSide : null,
  };
}

/**
 * Every solvency figure from one block of reads (see readSolvency). Pure: the same input always gives the same
 * report, and the app's frontend/src/lib/solvency.ts gives the same report for the same input.
 */
export function computeSolvency(input) {
  const { vault, engine } = input;
  const multiple = engine.maxProfitMultiple;
  const markets = input.markets.map((m) => marketSolvency(m, multiple));

  let worstNoOffsets = 0n;
  let worstNet = 0n;
  let traderPnl = 0n;
  let owedToWinners = 0n;
  let unpriced = 0;
  let openInterestSum = 0n;
  let exposureSum = 0n;
  let netExposure = 0n;
  let positionMargin = 0n;
  for (const m of markets) {
    worstNoOffsets += m.worstNoOffsets;
    worstNet += m.worstNet;
    if (m.pnl === null) unpriced += 1;
    else {
      traderPnl += m.pnl;
      owedToWinners += max(0n, m.longPnl) + max(0n, m.shortPnl);
    }
    openInterestSum += m.longOi + m.shortOi;
    exposureSum += m.longExposure + m.shortExposure;
    netExposure += m.netExposure;
    positionMargin += m.longMargin + m.shortMargin;
  }

  const assets = vault.totalHouseBalance;
  const verdict = worstNoOffsets === 0n ? "idle" : assets >= worstNoOffsets ? "covered" : assets >= worstNet ? "covered-net" : "short";

  let orderEscrowTotal = 0n;
  let openOrders = 0;
  for (const o of input.orders) {
    orderEscrowTotal += orderEscrow(o);
    if (isOpenOrder(Number(o.orderType))) openOrders += 1;
  }
  const engineBooks = positionMargin + orderEscrowTotal + engine.totalClaimable;
  const vaultBooks = vault.totalHouseBalance + vault.pendingStakerYield;
  const capBase = vault.totalAssets * engine.maxOiToNavBps;
  const cap = capBase / BPS;

  return {
    block: input.block,
    blockTime: input.blockTime,
    verdict,
    assets,
    maxProfitMultiple: multiple,
    worstNoOffsets,
    worstNet,
    coverageBps: coverageBps(assets, worstNoOffsets),
    netCoverageBps: coverageBps(assets, worstNet),
    // How much more the vault would need in each worst case (zero when it is covered).
    gapNoOffsets: max(0n, worstNoOffsets - assets),
    gapNet: max(0n, worstNet - assets),
    current: {
      traderPnl,
      engineTraderPnl: engine.unrealizedTraderPnl,
      owedToWinners,
      unpriced,
      realised: vault.totalHouseBalance,
      marked: vault.markedValue,
      nav: vault.totalAssets,
      entry: vault.entryValue,
    },
    exposure: {
      totalOpenInterest: engine.totalOpenInterest,
      openInterestSum,
      totalExposure: engine.totalExposure,
      exposureSum,
      maxOiToNavBps: engine.maxOiToNavBps,
      cap,
      capUsedBps: capBase > 0n ? (engine.totalExposure * BPS * BPS) / capBase : null,
      room: max(0n, cap - engine.totalExposure),
      net: netExposure,
      reservedLiquidity: engine.reservedLiquidity,
      reservedComputed: engine.maxOiToNavBps > 0n ? ceilDiv(netExposure * BPS, engine.maxOiToNavBps) : 0n,
    },
    reserved: {
      orderEscrow: orderEscrowTotal,
      openOrders,
      triggerOrders: input.orders.length - openOrders,
      ordersRead: input.orders.length,
      orderCount: engine.orderCount,
      positionMargin,
      claimable: engine.totalClaimable,
      engineBooks,
      engineBalance: engine.balance,
      stakerYield: vault.pendingStakerYield,
      vaultBooks,
      vaultBalance: vault.balance,
      reservedLiquidity: engine.reservedLiquidity,
      freeLiquidity: vault.freeLiquidity,
      shortfall: vault.totalShortfall,
    },
    liveness: {
      maxPriceAge: engine.maxPriceAge,
      paused: engine.paused,
      feeds: input.feeds.map((f) => ({ id: f.id, publishTime: f.publishTime, age: f.publishTime === null ? null : Math.max(0, input.blockTime - f.publishTime) })),
    },
    positionCount: engine.positionCount,
    markets,
  };
}

// ─────────────────────────────── Reading the chain ───────────────────────────────

const hex = (n) => `0x${BigInt(n).toString(16)}`;

/** Runs the thunks at most `limit` at a time (public RPCs rate-limit bursts), keeping their order; stops at a failure. */
async function inTurn(thunks, limit) {
  const out = new Array(thunks.length);
  let next = 0;
  let failed = false;
  const lane = async () => {
    while (next < thunks.length && !failed) {
      const i = next;
      next += 1;
      try {
        out[i] = await thunks[i]();
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, thunks.length)) }, lane));
  return out;
}

/**
 * Reads everything the figures need at one block (the latest, or `block`), so every figure agrees with every other
 * and anyone can repeat the calls at that block. `rpc.call(method, params)` is a JSON-RPC client (makeRpc). Behind a
 * load balancer the node that answers may not have the newest block yet, so a failed read of the latest block is
 * tried once more a few blocks back.
 */
export async function readSolvency(rpc, addresses, { block = null, pageSize = ORDER_PAGE, concurrency = 4 } = {}) {
  const head = await rpc.call("eth_getBlockByNumber", [block === null ? "latest" : hex(block), false]);
  if (!head) throw new Error(`block ${block ?? "latest"} not found`);
  try {
    return await readAt(rpc, addresses, head, { pageSize, concurrency });
  } catch (error) {
    const number = Number(BigInt(head.number));
    if (block !== null || number < 4) throw error;
    const earlier = await rpc.call("eth_getBlockByNumber", [hex(number - 3), false]);
    if (!earlier) throw error;
    return readAt(rpc, addresses, earlier, { pageSize, concurrency });
  }
}

async function readAt(rpc, { engine, lens, vault }, head, { pageSize, concurrency }) {
  const tag = head.number;
  const call = async (to, abi, functionName, args = []) => {
    const data = await rpc.call("eth_call", [{ to, data: encodeFunctionData({ abi, functionName, args }) }, tag]);
    return decodeFunctionResult({ abi, functionName, data });
  };
  const fromVault = (name) => () => call(vault, houseVaultAbi, name);
  const fromEngine = (name) => () => call(engine, perpEngineAbi, name);

  const [
    totalHouseBalance,
    totalAssets,
    markedValue,
    entryValue,
    pendingStakerYield,
    freeLiquidity,
    totalShortfall,
    totalOpenInterest,
    totalExposure,
    maxOiToNavBps,
    maxProfitMultiple,
    reservedLiquidity,
    unrealizedTraderPnl,
    totalClaimable,
    orderCount,
    positionCount,
    paused,
    maxPriceAge,
    usdc,
    oracle,
    views,
  ] = await inTurn(
    [
      fromVault("totalHouseBalance"),
      fromVault("totalAssets"),
      fromVault("markedValue"),
      fromVault("entryValue"),
      fromVault("pendingStakerYield"),
      fromVault("freeLiquidity"),
      fromVault("totalShortfall"),
      fromEngine("totalOpenInterest"),
      fromEngine("totalExposure"),
      fromEngine("maxOiToNavBps"),
      fromEngine("maxProfitMultiple"),
      fromEngine("reservedLiquidity"),
      fromEngine("unrealizedTraderPnl"),
      fromEngine("totalClaimable"),
      fromEngine("orderCount"),
      fromEngine("positionCount"),
      fromEngine("paused"),
      fromEngine("maxPriceAge"),
      fromEngine("usdc"),
      fromEngine("pyth"),
      () => call(lens, engineLensAbi, "getMarkets"),
    ],
    concurrency,
  );

  const markets = views.map((x) => ({
    id: x.id.toLowerCase(),
    symbol: x.market.symbol,
    feedId: x.market.feedId.toLowerCase(),
    quoteFeedId: x.market.quoteFeedId.toLowerCase() === ZERO32 ? null : x.market.quoteFeedId.toLowerCase(),
    enabled: x.market.enabled,
    expiry: Number(x.market.expiry),
    feeMode: Number(x.market.feeMode ?? 0),
    maxOiPerSide: x.market.maxOiPerSide,
    longOi: x.market.longOi,
    shortOi: x.market.shortOi,
    longUnits: x.market.longUnits,
    shortUnits: x.market.shortUnits,
    longMargin: x.market.longMargin ?? 0n,
    shortMargin: x.market.shortMargin ?? 0n,
    settlementPrice: x.market.settlementPrice,
    hasPrice: x.hasPrice,
    mid: x.price.mid,
    publishTime: Number(x.price.publishTime),
  }));

  // Every open order, a page at a time (the order of ids is stable within one block).
  const orders = [];
  for (let offset = 0n; offset < orderCount; offset += BigInt(pageSize)) {
    const [, page] = await call(lens, engineLensAbi, "getOrders", [offset, BigInt(pageSize)]);
    for (const o of page) {
      orders.push({ orderType: Number(o.orderType), margin: o.margin, feeBudget: o.feeBudget, executionFee: o.executionFee, takeProfit: o.takeProfit, stopLoss: o.stopLoss });
    }
    if (page.length === 0) break;
  }

  // Each feed once, in the order the markets list them.
  const feedIds = [...new Set(markets.flatMap((m) => (m.quoteFeedId ? [m.feedId, m.quoteFeedId] : [m.feedId])))];
  const [engineBalance, vaultBalance, ...stored] = await inTurn(
    [
      () => call(usdc, erc20Abi, "balanceOf", [engine]),
      () => call(usdc, erc20Abi, "balanceOf", [vault]),
      // A feed the oracle has never received reverts (PriceFeedNotFound): it has no publish time.
      ...feedIds.map((id) => () => call(oracle, oracleAbi, "getPriceUnsafe", [id]).catch(() => null)),
    ],
    concurrency,
  );
  const feeds = feedIds.map((id, i) => ({ id, publishTime: stored[i] ? Number(stored[i].publishTime) : null }));

  return {
    block: Number(BigInt(head.number)),
    blockTime: Number(BigInt(head.timestamp)),
    addresses: { engine: engine.toLowerCase(), lens: lens.toLowerCase(), vault: vault.toLowerCase(), usdc: usdc.toLowerCase(), oracle: oracle.toLowerCase() },
    vault: { totalHouseBalance, totalAssets, markedValue, entryValue, pendingStakerYield, freeLiquidity, totalShortfall, balance: vaultBalance },
    engine: {
      totalOpenInterest,
      totalExposure,
      maxOiToNavBps,
      maxProfitMultiple,
      reservedLiquidity,
      unrealizedTraderPnl,
      totalClaimable,
      orderCount,
      positionCount,
      paused,
      maxPriceAge,
      balance: engineBalance,
    },
    markets,
    orders,
    feeds,
  };
}

// ─────────────────────────────── File ───────────────────────────────

/** Recursively turns bigints into decimal strings. */
function plain(value) {
  if (typeof value === "bigint") return value.toString();
  if (Array.isArray(value)) return value.map(plain);
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = plain(v);
    return out;
  }
  return value;
}

/** The keeper's last tick from its /health JSON (status/keeper.json), or null. */
export function keeperHeartbeat(health, nowMs) {
  const at = Number(health?.last?.at);
  if (!health || !Number.isFinite(at) || at <= 0) return null;
  return { ok: health.ok === true, lastTickAt: at, ageSeconds: Math.max(0, Math.round((nowMs - at) / 1000)) };
}

/** The status/solvency.json document: the report, where it was read, and the source of every figure. */
export function serializeSolvency(report, { chainId, addresses, updatedAt, keeper = null }) {
  return plain({ schema: SCHEMA, chainId, ...addresses, updatedAt, keeper, ...report, sources: SOURCES });
}

function writeAtomic(file, doc) {
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(doc)}\n`);
  renameSync(tmp, file);
}

// ─────────────────────────────── Run ───────────────────────────────

export function settings(env) {
  const d = env.DEPLOYMENT ? JSON.parse(readFileSync(env.DEPLOYMENT, "utf8")) : {};
  const address = (name, key) => {
    const value = env[name] || d[key] || "";
    if (!/^0x[0-9a-fA-F]{40}$/.test(value)) throw new Error(`missing ${key} address (DEPLOYMENT file or ${name})`);
    return value.toLowerCase();
  };
  const chainId = Number(env.CHAIN_ID || d.chainId || 5042002);
  const urls = [
    ...new Set([
      ...(env.RPC_URLS ? env.RPC_URLS.split(/[\s,]+/).filter(Boolean) : []),
      ...(env.RPC_URL ? [env.RPC_URL] : []),
      ...(d.rpcUrl ? [d.rpcUrl] : []),
      ...(chainId === 5042002 ? ARC_TESTNET_RPCS : []),
    ]),
  ];
  if (!urls.length) throw new Error("set RPC_URL or RPC_URLS");
  let keeperHealth = null;
  if (env.KEEPER_HEALTH) {
    try {
      keeperHealth = JSON.parse(readFileSync(env.KEEPER_HEALTH, "utf8"));
    } catch {
      keeperHealth = null; // no heartbeat in this snapshot; the figures do not depend on it
    }
  }
  return {
    engine: address("PERP_ENGINE_ADDRESS", "engine"),
    lens: address("ENGINE_LENS_ADDRESS", "lens"),
    vault: address("HOUSE_VAULT_ADDRESS", "vault"),
    chainId,
    urls,
    file: resolve(env.SOLVENCY_FILE || "solvency.json"),
    block: env.BLOCK ? Number(env.BLOCK) : null,
    maxSeconds: Number(env.MAX_SECONDS || 60),
    keeperHealth,
  };
}

/**
 * Reads, computes and writes the snapshot. Rejects (and leaves the previous file untouched) if the RPC is on another
 * chain, a read fails, or the whole run takes longer than `maxSeconds`. `opts.rpc` replaces the JSON-RPC client.
 */
export async function runSolvency(opts, log = (...m) => console.log(new Date().toISOString(), "[solvency]", ...m)) {
  const rpc = opts.rpc ?? makeRpc(opts.urls, { timeoutMs: 15_000, attempts: 4, log: (m) => log(m) });
  let expired = false;
  const work = (async () => {
    const chainId = Number(BigInt(await rpc.call("eth_chainId", [])));
    if (chainId !== opts.chainId) throw new Error(`RPC is chain ${chainId}, expected ${opts.chainId}`);
    const input = await readSolvency(rpc, opts, { block: opts.block ?? null, pageSize: opts.pageSize ?? ORDER_PAGE });
    const report = computeSolvency(input);
    const now = opts.now ?? Date.now();
    const doc = serializeSolvency(report, { chainId, addresses: input.addresses, updatedAt: new Date(now).toISOString(), keeper: keeperHeartbeat(opts.keeperHealth, now) });
    // A run that ran out of time must not overwrite the file after the caller has given up on it.
    if (expired) throw new Error("expired");
    writeAtomic(opts.file, doc);
    return { report, doc };
  })();
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      expired = true;
      reject(new Error(`no complete read within ${opts.maxSeconds} s; ${opts.file} was left as it was`));
    }, opts.maxSeconds * 1000);
  });
  try {
    const result = await Promise.race([work, deadline]);
    const { report } = result;
    const ratio = (bps) => (bps === null ? "nothing owed" : `${(Number(bps) / 10_000).toFixed(2)}x`);
    log(
      `block ${report.block}: ${report.verdict}; assets ${report.assets}, worst case ${report.worstNoOffsets} (${ratio(report.coverageBps)}), ` +
        `net ${report.worstNet} (${ratio(report.netCoverageBps)}); ${report.markets.length} markets, ${report.reserved.ordersRead} orders -> ${opts.file}`,
    );
    return result;
  } finally {
    clearTimeout(timer);
    work.catch(() => {}); // settled after the deadline: nothing is waiting for it
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  runSolvency(settings(process.env))
    .then(() => process.exit(0))
    .catch((error) => {
      console.error(new Date().toISOString(), "[solvency] failed:", error?.message ?? error);
      if (process.env.GITHUB_ACTIONS) console.log(`::warning::solvency snapshot failed: ${String(error?.message ?? error).slice(0, 500)}`);
      process.exit(1);
    });
}
