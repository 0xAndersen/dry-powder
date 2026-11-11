/**
 * Solvency: can the house vault pay every winner? Pure arithmetic over one block of chain reads, for the /solvency
 * page. keeper/src/solvency.mjs computes the same report from the same input (same names, same rounding) for the
 * status/solvency.json snapshot; test/solvency.test.mjs checks that the two agree. docs/solvency.md explains each
 * figure.
 *
 * Amounts are collateral micro-units (6 decimals), prices 18 decimals, all bigint.
 *
 * Pure: no app modules (only types), so `node --test` can import it directly.
 */
import type { Hex } from "viem";

export const BPS = 10_000n;
/** PositionMath.UNIT_PRECISION: units are size * 1e36 / entry price. */
export const UNIT_PRECISION = 10n ** 36n;
/** Open orders read per EngineLens.getOrders call. */
export const ORDER_PAGE = 500;

// ─────────────────────────────── Input: one block of reads ───────────────────────────────

/** One market from EngineLens.getMarkets(): the Market struct's book and the lens's price. */
export type SolvencyMarketInput = {
  id: Hex;
  symbol: string;
  feedId: Hex;
  quoteFeedId: Hex | null;
  enabled: boolean;
  expiry: number;
  feeMode: number;
  maxOiPerSide: bigint;
  longOi: bigint;
  shortOi: bigint;
  longUnits: bigint;
  shortUnits: bigint;
  longMargin: bigint;
  shortMargin: bigint;
  settlementPrice: bigint;
  hasPrice: boolean;
  /** The usable price, or the last one the oracle holds; 0 when it has none. */
  mid: bigint;
  publishTime: number;
};

/** The parts of an open order (EngineLens.getOrders) that say what it holds in escrow. */
export type SolvencyOrderInput = { orderType: number; margin: bigint; feeBudget: bigint; executionFee: bigint; takeProfit: bigint; stopLoss: bigint };

export type SolvencyInput = {
  block: number;
  /** The block's timestamp: the clock for every age. */
  blockTime: number;
  addresses: { engine: string; lens: string; vault: string; usdc: string; oracle: string };
  vault: {
    totalHouseBalance: bigint;
    totalAssets: bigint;
    markedValue: bigint;
    entryValue: bigint;
    pendingStakerYield: bigint;
    freeLiquidity: bigint;
    totalShortfall: bigint;
    /** USDC.balanceOf(vault). */
    balance: bigint;
  };
  engine: {
    totalOpenInterest: bigint;
    totalExposure: bigint;
    maxOiToNavBps: bigint;
    maxProfitMultiple: bigint;
    reservedLiquidity: bigint;
    unrealizedTraderPnl: bigint;
    totalClaimable: bigint;
    orderCount: bigint;
    positionCount: bigint;
    paused: boolean;
    maxPriceAge: bigint;
    /** USDC.balanceOf(engine). */
    balance: bigint;
  };
  markets: SolvencyMarketInput[];
  orders: SolvencyOrderInput[];
  /** Every feed the markets price from, with the oracle's publish time (null: the oracle has never had a price). */
  feeds: { id: Hex; publishTime: number | null }[];
};

// ─────────────────────────────── Report ───────────────────────────────

export type Verdict = "idle" | "covered" | "covered-net" | "short";

export type MarketSolvency = {
  id: Hex;
  symbol: string;
  settled: boolean;
  longOi: bigint;
  shortOi: bigint;
  longMargin: bigint;
  shortMargin: bigint;
  /** The most the longs (shorts) together can win: their margin times the profit cap. */
  longCap: bigint;
  shortCap: bigint;
  /** Both sides at their cap at once. */
  worstNoOffsets: bigint;
  /** The most the vault owes at any one price, the other side's result at that price included. */
  worstNet: bigint;
  worstSide: "long" | "short" | null;
  /** The price of that worst case (0: the price falling to zero); null when it cannot be placed. */
  worstPrice: bigint | null;
  /** The price the engine marks the book at: the settlement price, else the oracle's last; null when none. */
  markPrice: bigint | null;
  /** Each side's PnL at the mark, bounded as the engine bounds it; positive: traders are owed. */
  longPnl: bigint | null;
  shortPnl: bigint | null;
  pnl: bigint | null;
  longExposure: bigint;
  shortExposure: bigint;
  netExposure: bigint;
  /** The fuller side's open interest against the market's per-side cap. */
  sideCapUsedBps: bigint | null;
};

export type SolvencyReport = {
  block: number;
  blockTime: number;
  verdict: Verdict;
  /** HouseVault.totalHouseBalance(): what pays winners. */
  assets: bigint;
  maxProfitMultiple: bigint;
  worstNoOffsets: bigint;
  worstNet: bigint;
  /** assets / worst case in basis points, rounded down; null when nothing can be owed. */
  coverageBps: bigint | null;
  netCoverageBps: bigint | null;
  gapNoOffsets: bigint;
  gapNet: bigint;
  current: {
    traderPnl: bigint;
    engineTraderPnl: bigint;
    owedToWinners: bigint;
    /** Markets with open interest and no price (left out of the PnL, as the engine leaves them out). */
    unpriced: number;
    realised: bigint;
    marked: bigint;
    nav: bigint;
    entry: bigint;
  };
  exposure: {
    totalOpenInterest: bigint;
    openInterestSum: bigint;
    totalExposure: bigint;
    exposureSum: bigint;
    maxOiToNavBps: bigint;
    cap: bigint;
    capUsedBps: bigint | null;
    room: bigint;
    net: bigint;
    reservedLiquidity: bigint;
    reservedComputed: bigint;
  };
  reserved: {
    orderEscrow: bigint;
    openOrders: number;
    triggerOrders: number;
    ordersRead: number;
    orderCount: bigint;
    positionMargin: bigint;
    claimable: bigint;
    engineBooks: bigint;
    engineBalance: bigint;
    stakerYield: bigint;
    vaultBooks: bigint;
    vaultBalance: bigint;
    reservedLiquidity: bigint;
    freeLiquidity: bigint;
    shortfall: bigint;
  };
  liveness: {
    maxPriceAge: bigint;
    paused: boolean;
    feeds: { id: Hex; publishTime: number | null; age: number | null }[];
  };
  positionCount: bigint;
  markets: MarketSolvency[];
};

// ─────────────────────────────── Arithmetic ───────────────────────────────

const min = (a: bigint, b: bigint) => (a < b ? a : b);
const max = (a: bigint, b: bigint) => (a > b ? a : b);
const absDiff = (a: bigint, b: bigint) => (a > b ? a - b : b - a);
/** Rounds up; `a` >= 0, `b` > 0. */
const ceilDiv = (a: bigint, b: bigint) => (a === 0n ? 0n : (a - 1n) / b + 1n);

/** PerpEngineExt._bound: a side's PnL held between losing all of its margin and winning its capped profit. */
export function bound(pnl: bigint, margin: bigint, multiple: bigint): bigint {
  const low = -margin;
  const high = margin * multiple;
  return pnl < low ? low : pnl > high ? high : pnl;
}

/** OrderType.LimitOpen and OrderType.StopOpen: orders that escrow margin and open a position. */
export const isOpenOrder = (orderType: number) => orderType === 0 || orderType === 4;

/**
 * What an open order holds in the engine: an open order its margin, fee budget and one execution fee for itself and
 * each bracket (PerpEngineBase._createLimitOrder); a take-profit, stop-loss or close order its execution fee.
 */
export function orderEscrow(o: SolvencyOrderInput): bigint {
  if (!isOpenOrder(Number(o.orderType))) return o.executionFee;
  const brackets = (o.takeProfit !== 0n ? 1n : 0n) + (o.stopLoss !== 0n ? 1n : 0n);
  return o.margin + o.feeBudget + (1n + brackets) * o.executionFee;
}

/** Coverage in basis points (assets / owed, rounded down); null when nothing can be owed. */
export const coverageBps = (assets: bigint, owed: bigint): bigint | null => (owed > 0n ? (assets * BPS) / owed : null);

/** One market's worst case, book at its current price, and exposure. */
export function marketSolvency(m: SolvencyMarketInput, multiple: bigint): MarketSolvency {
  const longCap = m.longMargin * multiple;
  const shortCap = m.shortMargin * multiple;
  const longExposure = min(m.longOi, longCap);
  const shortExposure = min(m.shortOi, shortCap);
  const settled = m.settlementPrice !== 0n;
  // The engine marks with the settlement price once a dated market has settled, otherwise with the oracle's last price.
  const markPrice = settled ? m.settlementPrice : m.mid > 0n ? m.mid : null;
  const open = m.longOi !== 0n || m.shortOi !== 0n;

  let longPnl: bigint | null = null;
  let shortPnl: bigint | null = null;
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
  let worstSide: "long" | "short" | null = null;
  let worstPrice: bigint | null = null;
  if (m.longOi > 0n) {
    let owed = longCap;
    let price: bigint | null = null;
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
    let price: bigint | null = null;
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

/** Every solvency figure from one block of reads. The same input gives the same report as keeper/src/solvency.mjs. */
export function computeSolvency(input: SolvencyInput): SolvencyReport {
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
      owedToWinners += max(0n, m.longPnl ?? 0n) + max(0n, m.shortPnl ?? 0n);
    }
    openInterestSum += m.longOi + m.shortOi;
    exposureSum += m.longExposure + m.shortExposure;
    netExposure += m.netExposure;
    positionMargin += m.longMargin + m.shortMargin;
  }

  const assets = vault.totalHouseBalance;
  const verdict: Verdict = worstNoOffsets === 0n ? "idle" : assets >= worstNoOffsets ? "covered" : assets >= worstNet ? "covered-net" : "short";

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

// ─────────────────────────────── One account's positions ───────────────────────────────

/** A position (EngineLens.getTraderPositions) as the worst case sees it. */
export type PositionInput = { priceId: Hex; isLong: boolean; margin: bigint; size: bigint; entryPrice: bigint };

/**
 * The most one position can win (its margin times the profit cap) and the price at which it would, from its entry:
 * a long at entry * (1 + cap / size), a short at entry * (1 - cap / size). Null for a short that cannot reach the cap
 * (at 10x or less it wins at most its size, as the price falls to zero).
 */
export function positionWorstCase(p: PositionInput, multiple: bigint): { cap: bigint; capPrice: bigint | null } {
  const cap = p.margin * multiple;
  if (p.size === 0n || p.entryPrice === 0n) return { cap, capPrice: null };
  if (p.isLong) return { cap, capPrice: p.entryPrice + ceilDiv(p.entryPrice * cap, p.size) };
  if (cap >= p.size) return { cap, capPrice: null };
  return { cap, capPrice: (p.entryPrice * (p.size - cap)) / p.size };
}

// ─────────────────────────────── Display helpers ───────────────────────────────

/** A coverage ratio from basis points, truncated (never rounded up): 9_999n -> "0.99x", 138_812n -> "13.8x". */
export function fmtCoverage(bps: bigint | null): string {
  if (bps === null) return "—";
  const hundredths = bps / 100n;
  const whole = hundredths / 100n;
  const group = (n: bigint) => n.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  if (whole >= 100n) return `${group(whole)}x`;
  if (whole >= 10n) return `${whole}.${(hundredths % 100n) / 10n}x`;
  return `${whole}.${(hundredths % 100n).toString().padStart(2, "0")}x`;
}

/** A fraction in basis points as a percentage, truncated to one decimal: 1_234n -> "12.3%". */
export function fmtBpsShare(bps: bigint | null): string {
  if (bps === null) return "—";
  const tenths = bps / 10n;
  return `${(tenths / 10n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",")}.${tenths % 10n}%`;
}

// ─────────────────────────────── The keeper's snapshot (status/solvency.json) ───────────────────────────────

export type SolvencySnapshot = {
  block: number;
  blockTime: number;
  updatedAt: string | null;
  verdict: Verdict;
  assets: bigint;
  worstNoOffsets: bigint;
  worstNet: bigint;
  coverageBps: bigint | null;
  netCoverageBps: bigint | null;
};

export type SnapshotResult = { status: "ready"; snapshot: SolvencySnapshot } | { status: "mismatch" } | { status: "error"; error: string };

const VERDICTS: readonly Verdict[] = ["idle", "covered", "covered-net", "short"];

/** Reads a parsed status/solvency.json for this deployment; only the headline is used. */
export function parseSnapshot(json: unknown, deployment: { chainId: number; engine: string }): SnapshotResult {
  if (!json || typeof json !== "object") return { status: "error", error: "not a JSON object" };
  const j = json as Record<string, unknown>;
  if (j.schema !== 1) return { status: "error", error: `unknown solvency schema ${String(j.schema)}` };
  if (Number(j.chainId) !== deployment.chainId || String(j.engine ?? "").toLowerCase() !== deployment.engine.toLowerCase()) return { status: "mismatch" };
  const big = (v: unknown): bigint | null => {
    if (typeof v !== "string" && typeof v !== "number") return null;
    try {
      return BigInt(v);
    } catch {
      return null;
    }
  };
  const block = Number(j.block);
  const assets = big(j.assets);
  const worstNoOffsets = big(j.worstNoOffsets);
  const worstNet = big(j.worstNet);
  const verdict = VERDICTS.find((v) => v === j.verdict);
  if (!Number.isSafeInteger(block) || assets === null || worstNoOffsets === null || worstNet === null || !verdict) return { status: "error", error: "the snapshot is incomplete" };
  return {
    status: "ready",
    snapshot: {
      block,
      blockTime: Number(j.blockTime) || 0,
      updatedAt: typeof j.updatedAt === "string" ? j.updatedAt : null,
      verdict,
      assets,
      worstNoOffsets,
      worstNet,
      coverageBps: big(j.coverageBps),
      netCoverageBps: big(j.netCoverageBps),
    },
  };
}
