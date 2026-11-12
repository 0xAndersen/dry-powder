// The two off-chain roles a Dry Powder deployment on a publisher oracle needs:
//
//  publisher  streams the exchanges' prices (sources.mjs), signs PublisherOracle updates and pushes them on-chain
//             when a market moved past its threshold (`moveBps`, `turboMoveBps`, per-market overrides) or a feed is
//             older than the heartbeat (for readers: the app, direct traders).
//  keeper     liquidates and executes triggered orders (including keeper-filled market orders) the moment the price
//             makes them due, settles dated markets and their positions, settles vault epochs, and pokes the
//             add-ons. Every call is simulated first, so a lost race costs nothing.
//
// It reacts rather than polls. Open positions (with their liquidation prices) and pending orders are kept in memory,
// refreshed from the lens whenever the engine emits an event and every `bookRefreshMs`. Each time a venue's quote
// changes, the markets on that feed are re-checked; a crossed liquidation price or trigger is executed at once, in
// a transaction that carries the freshly signed price itself (`liquidateBatch` and `executeOrder` take a price
// update), so the price and the action land together. A fast loop (`tick`, every TICK_MS) catches what the
// event path cannot see (new orders already through the market, liquidation prices moved by funding or margin).
//
// It holds no state that matters: everything is re-read from the chain, so it can be restarted, moved between hosts
// or run on a schedule.
//
// Without a publisher (KEEPER_MODE=executor) it is a keeper anyone can run: it signs no prices and acts only on
// what is already on-chain, earning the execution fees and liquidation rewards it collects. Running a second one
// beside the venue's means fills never depend on one operator (roadmap 10).
import { parseEther, parseEventLogs, toFunctionSelector } from "viem";
import * as ABIS from "./abi.mjs";
import { engineLensAbi, houseVaultAbi, perpEngineAbi, publisherOracleAbi } from "./abi.mjs";
import { FEEDS, FEED_BY_ID, quoteToPrice, signUpdate } from "./feeds.mjs";
import { GUARD_ABI, NORMAL_VOL, guardCalls, hotReasons, makeGuardController, makeVolSignal } from "./guard.mjs";
import { makeLatency, makeNoiseMeter, makeRate } from "./metrics.mjs";
import { PRIORITY, makeGate, makeSender, withHeadroom } from "./sender.mjs";

export { withHeadroom };

// Errors raised by any protocol contract, so a revert deep in the vault or the oracle is decoded by name.
const ERRORS = [...new Map(Object.values(ABIS).flat().filter((x) => x.type === "error").map((x) => [x.name + x.inputs.length, x])).values()];

const E18 = 10n ** 18n;
const GWEI = 10n ** 9n;
const PAGE = 200n;
// Reverts that mean "lost a race" or "not yet", not a fault.
const BENIGN = new Set([
  "NothingToLiquidate", "OrderNotFound", "TriggerNotMet", "PriceBeforeOrder", "PriceNotAfterOpen", "PositionLiquidatable",
  "PositionExists", "OraclePriceStale", "InvalidTrigger", "EnforcedPause", "MarketDisabled", "LeverageOutOfRange",
  "MarginTooLow", "MarketOiCapExceeded", "VaultOiCapExceeded", "MarketExpired", "PositionNotFound", "EpochNotOver",
  "MarketAlreadySettled", "PriceBeforeExpiry", "MarketNotExpired", "MarketNotSettled", "OracleConfidenceTooWide",
  "OraclePriceUnavailable", "OrderHasExpired", "NothingToCancel", "OrdersOnly",
  // v3.3: an exit inside its position's minimum hold, an increase past the market's position cap.
  "HoldNotOver", "PositionTooLarge",
]);

// Selector -> error name, for reverts viem reports only by signature.
const BY_SELECTOR = new Map(ERRORS.map((x) => [toFunctionSelector(`${x.name}(${x.inputs.map((i) => i.type).join(",")})`), x.name]));

const revertName = (e) => {
  let x = e;
  while (x) {
    if (x.data?.errorName) return x.data.errorName;
    if (typeof x.signature === "string" && BY_SELECTOR.has(x.signature)) return BY_SELECTOR.get(x.signature);
    x = x.cause;
  }
  const sel = /signature:\s*(0x[0-9a-fA-F]{8})/.exec(String(e?.message ?? ""));
  if (sel && BY_SELECTOR.has(sel[1].toLowerCase())) return BY_SELECTOR.get(sel[1].toLowerCase());
  const m = /reverted with the following reason:\s*\n?\s*([A-Za-z]+)|Error: ([A-Za-z]+)\(/.exec(String(e?.message ?? ""));
  return m ? m[1] || m[2] : null;
};

/** Mirrors PerpEngine trigger conditions (0 LimitOpen, 1 TakeProfit, 2 StopLoss, 3 Close, 4 StopOpen). Opens and
 *  closes compare the price they fill at: the ask for a buy and the bid for a sell, or the mid in an Upside (Turbo)
 *  market (`atMid`); take-profits and stops always compare the mid. */
export function triggered(type, isLong, trigger, px, atMid = false) {
  const buy = atMid ? px.mid : px.ask;
  const sell = atMid ? px.mid : px.bid;
  if (type === 0) return isLong ? buy <= trigger : sell >= trigger;
  if (type === 4) return isLong ? buy >= trigger : sell <= trigger;
  if (type === 1) return isLong ? px.mid >= trigger : px.mid <= trigger;
  if (type === 2) return isLong ? px.mid <= trigger : px.mid >= trigger;
  return trigger === 0n || (isLong ? sell >= trigger : buy <= trigger);
}

/** True for a market in the Upside fee mode (Market.feeMode 1): fills at the mid. */
export const fillsAtMid = (m) => Number(m?.market?.feeMode ?? 0) === 1;

/** True when order `o` can no longer execute at chain time `now` (Order.expiresAt, 0 = never). */
export const isExpired = (o, now) => Number(o.expiresAt ?? 0n) !== 0 && now > Number(o.expiresAt);
/** Lens liquidation price (PositionMath.liquidationPrice): a long at or below it, a short at or above it.
 *  Zero means a long no price can liquidate, or a short every price does; both fall out of the comparison.
 *  Since v3.3 the lens prices it at the position's own threshold (its leverage band's: 80% above 2000x in BTC and
 *  ETH Turbo), so detection needs nothing else. */
export const isLiquidatable = (isLong, lp, mid) => (isLong ? mid <= lp : mid >= lp);
/** v3.3: true while lens position view `v` is inside its minimum hold at chain time `now` (whole seconds): its
 *  close orders, take-profits and stop-losses would revert HoldNotOver, so they wait on the book. Liquidation never
 *  waits. */
export const inHold = (v, now) => now < Number(v?.holdUntil ?? 0n);

/** True when moving a stop from `current` to `next` is too small a step to be worth a transaction. */
export const trailStepTooSmall = (current, next, stepBps = 10) => {
  const diff = next > current ? next - current : current - next;
  return diff * 10_000n < current * BigInt(stepBps);
};

/** True when an open order would fill at or through its take-profit or stop-loss (PerpEngine._validateBrackets). */
export function gapsBracket(o, px, atMid = false) {
  const fill = atMid ? px.mid : o.isLong ? px.ask : px.bid;
  if (o.takeProfit !== 0n && (o.isLong ? o.takeProfit <= fill : o.takeProfit >= fill)) return true;
  if (o.stopLoss !== 0n && (o.isLong ? o.stopLoss >= fill : o.stopLoss <= fill)) return true;
  return false;
}

/** One feed's leg at its integer oracle price and confidence, as the engine reads it (18-decimal band). */
export function legOf(feed, price, conf) {
  const scale = 10n ** BigInt(18 + feed.expo);
  return { f: feed, price, conf, mid: price * scale, bid: (price - conf) * scale, ask: (price + conf) * scale };
}

/** Price band the engine computes for market `m` from its feed legs (PythOracle.peek: crosses, then inversion). */
export function marketPx(m, legs) {
  const [a, b] = legs;
  let { bid, ask, mid } = a;
  if (b) {
    bid = (bid * E18) / b.ask;
    ask = (ask * E18 + b.bid - 1n) / b.bid;
    mid = (mid * E18) / b.mid;
  }
  if (m.market.invert) {
    const one = E18 * E18;
    [bid, ask] = [one / ask, (one + bid - 1n) / bid];
    mid = one / mid;
  }
  return { bid, ask, mid };
}

/** A market's mid from its feeds' mids (floats): base over quote, inverted when the market is. */
export function marketMid(m, mids) {
  const [a, b] = mids;
  if (!(a > 0) || (mids.length > 1 && !(b > 0))) return null;
  const x = mids.length > 1 ? a / b : a;
  return m.market.invert ? 1 / x : x;
}

/** The move (bps) that republishes market `m`: per-symbol override, else Turbo (Upside) or Standard threshold. */
export function moveBpsFor(m, { moveBps = 5, turboMoveBps = moveBps, marketMoveBps = {} } = {}) {
  const own = marketMoveBps[m.market.symbol];
  if (own !== undefined) return own;
  return fillsAtMid(m) ? turboMoveBps : moveBps;
}

/**
 * Publish time for an update signed now: the chain's clock, never more than a second ahead of it (so never past the
 * oracle's two-second allowance). With `ahead` (liquidations and fills) it is also strictly after `newest`, the
 * latest publish time the oracle holds or will hold for the feeds involved, when that is possible: an update that is
 * not newer is ignored by the oracle, and the action would run on the older price. Plain pushes never take that
 * second ahead, so it stays free for the next liquidation.
 */
export function stampTime(chainNow, wallSec, newest = 0, ahead = true) {
  let pt = Math.max(chainNow, Math.min(wallSec, chainNow + 1));
  if (ahead && pt <= newest) pt = Math.min(newest + 1, chainNow + 1);
  return pt;
}

// Strategies add-on enums (contracts/src/Strategies.sol).
const STRATEGY_ACTIVE = 1;
const STRATEGY_COPY = 2;
const FLAT = 0;
const LONG = 1;
const SHORT = 2;
const sideOf = (p) => (p ? (p.isLong ? LONG : SHORT) : FLAT);

/**
 * Mirrors Strategies' copy target: true when the copy's position is off what its leader's says (another side, or
 * more than 10% off the scaled size), so a sample would trade. `posBy` maps trader + market id (lower case) to a
 * position. A copy sitting out the leader's trade it was closed out of is not, until the leader moves on.
 */
export function copyOff(s, posBy) {
  const c = s.config;
  const market = s.marketId.toLowerCase();
  const lead = posBy.get(c.leader.toLowerCase() + market);
  let side = sideOf(lead);
  if (side === SHORT && !c.allowShort) side = FLAT;
  if (BigInt(s.state.blockedAt) !== 0n) return !(side !== FLAT && BigInt(lead.openedAt) === BigInt(s.state.blockedAt));
  let size = 0n;
  if (side !== FLAT) {
    size = (BigInt(lead.size) * BigInt(c.ratioBps)) / 10_000n;
    if (size > BigInt(c.maxSize)) size = BigInt(c.maxSize);
    if (size === 0n) side = FLAT;
  }
  const mine = posBy.get(s.account.toLowerCase() + market);
  const have = sideOf(mine);
  if (side === FLAT) return have !== FLAT;
  if (have !== side) return true;
  const held = BigInt(mine.size);
  const off = held > size ? held - size : size - held;
  return off * 10_000n > size * 1_000n;
}

/**
 * Whether a live strategy may have something to do at chain time `now` (seconds, bigint); the contract's `due()`
 * has the last word. An order of its own on the book (settled or gone stale), a step left to take, or a sample due:
 * trend and mean reversion sample every interval, a copy only when its position and its leader's differ (an idle
 * copy costs nothing).
 */
export function strategyCandidate(s, now, posBy) {
  const st = s.state;
  if (Number(st.status) !== STRATEGY_ACTIVE) return false;
  if (BigInt(st.pendingOrder) !== 0n) return true;
  if (st.todo && BigInt(st.actAt) <= now) return true;
  if (BigInt(st.nextAt) > now) return false;
  return Number(s.config.kind) !== STRATEGY_COPY || copyOff(s, posBy);
}

const push = (map, k, v) => {
  const list = map.get(k);
  if (list) list.push(v);
  else map.set(k, [v]);
};
const short = (e) => String(e?.shortMessage ?? e?.message ?? e).split("\n")[0].slice(0, 240);

export function makeOperator({ pub, publisher, keeper, funder, guardian = null, chainId, addresses, kraken, opts, log, warn = (msg) => log("gas", msg), background = [] }) {
  const { engine, lens, vault, oracle } = addresses;
  // The combined price source (the median of the venues); unused by an executor, which signs nothing.
  const prices = publisher ? kraken : null;
  const stats = { ticks: 0, pushes: 0, feedsPushed: 0, executed: 0, liquidated: 0, settledMarkets: 0, settledPositions: 0, epochs: 0, topUps: 0, benign: {}, errors: {}, wideFeeds: {}, lastError: null };
  const o = {
    // Reader pushes (updatePriceFeeds on its own) only serve the app and explorers, so they follow demand: a market
    // with open interest or orders gets a push on a move of moveBps (Turbo: turboMoveBps, per market:
    // marketMoveBps) or after heartbeatSeconds; one with nothing open only every idleHeartbeatSeconds.
    heartbeatSeconds: 60,
    idleHeartbeatSeconds: 1_800,
    moveBps: 10,
    turboMoveBps: undefined,
    marketMoveBps: {},
    // The tip a reader push offers (gwei); liquidations, fills and the rest offer priorityFeeGwei.
    pushPriorityFeeGwei: 0,
    batchSize: 20,
    bookRefreshMs: 5_000,
    slowTickMs: 3_000,
    receiptPollMs: 250,
    slowP95Ms: 2_000,
    latencyWindowMs: 3_600_000,
    settleMarketDelaySeconds: 0,
    settlePositionsDelaySeconds: 600,
    settleEpochs: true,
    // Liquidations and fills go out without a simulation round trip, at these gas limits (only the gas used is
    // paid); `urgentPresimulate` simulates and estimates them first instead, as everything else is.
    urgentPresimulate: false,
    urgentGasFill: 2_000_000,
    urgentGasLiquidation: 500_000,
    urgentGasPerKey: 300_000,
    // Arc drops transactions priced under 20 gwei without a word: never offer less.
    minPriceGwei: chainId === 5042002 ? 20 : 0,
    ...opts,
  };
  if (o.turboMoveBps === undefined) o.turboMoveBps = o.moveBps;
  const g = {
    enabled: false,
    markets: ["BTC-USD-TURBO", "ETH-USD-TURBO"],
    cap: 1000,
    theta: 2,
    jumpSigmas: 6,
    halfLifeS: 30,
    cooldownS: 60,
    holdS: 3_000,
    rearmS: 600,
    latencyP95Ms: 1_000,
    latencyMin: 3,
    latencyWindowS: 600,
    stallMs: 5_000,
    etaBp: 0.5,
    normalVol: NORMAL_VOL,
    ...(o.guard ?? {}),
  };
  const backoff = new Map(); // id -> [count, until]
  const ready = (id) => !backoff.has(id) || Date.now() >= backoff.get(id)[1];
  const defer = (id) => {
    const n = (backoff.get(id)?.[0] ?? 0) + 1;
    backoff.set(id, [n, Date.now() + Math.min(60_000, 500 * 2 ** n)]);
  };
  const count = (bucket, k) => (bucket[k] = (bucket[k] ?? 0) + 1);
  const settledSeen = new Map();
  const latency = makeLatency({ windowMs: o.latencyWindowMs });
  // How long each new order (an entry, or a take-profit or stop-loss) waited before the keeper's book had it: the
  // part of a trader's wait that the crossing-to-execution latency above does not see (1 s resolution: the chain
  // stamps orders in whole seconds). Kept apart so the guard's latency check is unchanged.
  const discovery = makeLatency({ windowMs: o.latencyWindowMs });
  const seenOrders = new Set();
  const startedAtS = Math.floor(Date.now() / 1000);
  const tickRate = makeRate();
  const publishRate = makeRate();
  const localChain = chainId === 31337;
  let maxConfBps = 50n;
  // The engine's price age limit for reads without an update (add-on pokes read the stored price).
  let maxPriceAge = 10;
  let lastRisk = 0;
  let stopping = false;

  // ─── chain clock and fees ───
  const head = { number: -1n, timestamp: 0, baseFee: null, seenAt: 0 };
  const noteHead = (b) => {
    if (!b || b.number === null || b.number < head.number) return;
    head.number = b.number;
    head.timestamp = Number(b.timestamp);
    head.baseFee = b.baseFeePerGas ?? null;
    head.seenAt = Date.now();
  };
  // Chain time now: the last block's timestamp plus the turns of the second since it was read (block timestamps
  // follow the clock, so this never runs ahead of the next block), and never before what the book shows has
  // happened (a position opened, an order placed).
  const clock = () => {
    const wall = Date.now();
    const turns = head.seenAt ? Math.max(0, Math.floor(wall / 1000) - Math.floor(head.seenAt / 1000)) : 0;
    return { chainNow: Math.max(head.timestamp + turns, book?.maxTs ?? 0), wallSec: Math.floor(wall / 1000) };
  };
  const clockForStamp = async () => {
    if (Date.now() - head.seenAt > (localChain ? 250 : 1_500)) noteHead(await pub.getBlock().catch(() => null));
    return clock();
  };
  const gwei = (x) => BigInt(Math.round(Number(x) * 1e9));
  /** EIP-1559 fees: max(2 base + tip, MIN_FEE_GWEI), tip by priority (the lowest for reader pushes). */
  async function fees(priority = PRIORITY.other) {
    if (head.baseFee === null || Date.now() - head.seenAt > 3_000) noteHead(await pub.getBlock());
    const base = head.baseFee ?? 20n * GWEI;
    const minPrice = gwei(o.minPriceGwei ?? 0);
    let tip = gwei(priority === PRIORITY.publish ? (o.pushPriorityFeeGwei ?? 0) : (o.priorityFeeGwei ?? 1));
    // The price actually paid is base + tip: keep that at the chain's minimum too.
    if (base + tip < minPrice) tip = minPrice - base;
    let max = base * 2n + tip;
    const floor = gwei(o.minFeeGwei ?? 25);
    if (max < floor) max = floor;
    if (max < minPrice) max = minPrice;
    return { maxFeePerGas: max, maxPriorityFeePerGas: tip };
  }
  const sender = makeSender({ pub, chainId, fees, receiptPollMs: o.receiptPollMs, urgentPollMs: o.urgentPollMs ?? Math.min(100, o.receiptPollMs) });
  // Gas actually used, per function (what the urgent limits must cover).
  const gasUsed = {};
  const noteGas = (fn, r, per = 1) => {
    const x = (gasUsed[fn] ??= { n: 0, max: 0, sum: 0 });
    const used = Number(r.receipt.gasUsed) / per;
    x.n += 1;
    x.sum += used;
    x.max = Math.max(x.max, used);
  };

  /** Simulate, then send and wait. Returns { receipt, sentAt, confirmedAt }, or null when the call would revert
   *  benignly, failed, or is a dry run. */
  async function send(wallet, address, abi, functionName, args, id, { priority = PRIORITY.other, onSent, gas, estimateOnly } = {}) {
    if (id && !ready(id)) return null;
    try {
      const r = await sender.send(wallet, { address, abi: [...abi, ...ERRORS], functionName, args, priority, dryRun: o.dryRun, onSent, gas, estimateOnly });
      if (!r) {
        log("dry-run", functionName, JSON.stringify(args, (_, v) => (typeof v === "bigint" ? String(v) : v)).slice(0, 160));
        return null;
      }
      if (id) backoff.delete(id);
      return r;
    } catch (e) {
      const name = revertName(e);
      if (name && BENIGN.has(name)) count(stats.benign, name);
      else {
        count(stats.errors, name ?? functionName);
        const msg = String(e?.shortMessage ?? e?.message ?? e).split("\n").map((l) => l.trim()).filter(Boolean);
        // The node's own words ("nonce too low", "insufficient funds") sit at the bottom of viem's cause chain.
        let detail = null;
        for (let x = e; x; x = x.cause) if (typeof x.details === "string" && x.details) detail = x.details;
        stats.lastError = `${functionName}: ${msg.slice(0, 2).join(" ")}${detail && !msg.join(" ").includes(detail) ? ` (${detail})` : ""}`.slice(0, 300);
        log("error", stats.lastError);
      }
      if (id) defer(id);
      return null;
    }
  }

  // ─── the book: markets, positions and orders in memory ───
  let book = null;
  let bookDirty = true;
  let logCursor = null;
  // What the oracle holds per feed ({ publishTime, mid }), from chain reads and our own confirmed transactions, and
  // the latest publish time we have broadcast per feed (confirmed or not).
  const published = new Map();
  const signedAt = new Map();
  // Prices broadcast and not yet confirmed, per feed ({ mid, n }): the move check counts them as published, so a
  // liquidation carrying a price is not followed by a push of the same price.
  const inFlightMid = new Map();
  const flying = (legs) => {
    for (const l of legs) {
      const cur = inFlightMid.get(l.f.key);
      inFlightMid.set(l.f.key, { mid: l.midF, n: (cur?.n ?? 0) + 1 });
    }
    let done = false;
    return () => {
      if (done) return;
      done = true;
      for (const l of legs) {
        const cur = inFlightMid.get(l.f.key);
        if (!cur || cur.n <= 1) inFlightMid.delete(l.f.key);
        else cur.n -= 1;
      }
    };
  };
  const notePublished = (key, publishTime, mid) => {
    const cur = published.get(key);
    if (!cur || publishTime > cur.publishTime) published.set(key, { publishTime, mid });
  };
  const noteSigned = (key, pt) => signedAt.set(key, Math.max(signedAt.get(key) ?? 0, pt));
  // The newest update broadcast per feed, signed bytes included ({ pt, data, leg }): an action that cannot take a
  // newer price this second can still run on this one, carrying it again so it is in place whichever lands first.
  const lastSigned = new Map();
  const noteBroadcast = (leg, pt, data) => {
    const cur = lastSigned.get(leg.f.key);
    if (!cur || pt >= cur.pt) lastSigned.set(leg.f.key, { pt, data, leg });
  };
  const newestFor = (feeds) => feeds.reduce((n, f) => Math.max(n, published.get(f.key)?.publishTime ?? 0, signedAt.get(f.key) ?? 0), 0);

  async function readAll() {
    const [markets, pc, oc] = await Promise.all([
      pub.readContract({ address: lens, abi: engineLensAbi, functionName: "getMarkets" }),
      pub.readContract({ address: engine, abi: perpEngineAbi, functionName: "positionCount" }),
      pub.readContract({ address: engine, abi: perpEngineAbi, functionName: "orderCount" }),
    ]);
    const posPages = [];
    for (let at = 0n; at < pc; at += PAGE) posPages.push(pub.readContract({ address: lens, abi: engineLensAbi, functionName: "getPositions", args: [at, PAGE] }));
    const ordPages = [];
    for (let at = 0n; at < oc; at += PAGE) ordPages.push(pub.readContract({ address: lens, abi: engineLensAbi, functionName: "getOrders", args: [at, PAGE] }));
    const [posRes, ordRes] = await Promise.all([Promise.all(posPages), Promise.all(ordPages)]);
    const positions = posRes.flat();
    const orders = [];
    for (const [ids, list] of ordRes) list.forEach((x, i) => orders.push({ id: ids[i], ...x }));
    return { markets, positions, orders };
  }

  async function onchainFeeds() {
    const out = new Map();
    await Promise.all(
      FEEDS.map(async (f) => {
        try {
          const p = await pub.readContract({ address: oracle, abi: publisherOracleAbi, functionName: "getPriceUnsafe", args: [f.id] });
          out.set(f.key, { publishTime: Number(p.publishTime), mid: Number(p.price) * 10 ** p.expo });
        } catch {
          // No price yet for this feed.
        }
      }),
    );
    return out;
  }

  const feedsOf = (m) => {
    const out = [];
    const a = FEED_BY_ID.get(m.market.feedId.toLowerCase());
    if (a) out.push(a);
    const b = FEED_BY_ID.get(m.market.quoteFeedId.toLowerCase());
    if (b) out.push(b);
    return out;
  };

  async function refreshBook() {
    const [view, feeds] = await Promise.all([readAll(), publisher ? onchainFeeds() : null]);
    const byId = new Map();
    const posByMarket = new Map();
    const ordByMarket = new Map();
    const posBy = new Map();
    const feedMarkets = new Map();
    let maxTs = 0;
    for (const m of view.markets) {
      byId.set(m.id.toLowerCase(), m);
      for (const f of feedsOf(m)) push(feedMarkets, f.key, m);
    }
    for (const v of view.positions) {
      const id = v.position.priceId.toLowerCase();
      push(posByMarket, id, v);
      posBy.set(v.position.trader.toLowerCase() + id, v);
      maxTs = Math.max(maxTs, Number(v.position.openedAt));
    }
    for (const x of view.orders) {
      push(ordByMarket, x.priceId.toLowerCase(), x);
      maxTs = Math.max(maxTs, Number(x.createdAt));
    }
    if (feeds) for (const [k, v] of feeds) notePublished(k, v.publishTime, v.mid);
    book = { at: Date.now(), ...view, byId, posByMarket, ordByMarket, posBy, feedMarkets, maxTs };
    const nowS = clock().chainNow;
    const current = new Set();
    for (const x of view.orders) {
      const id = String(x.id);
      current.add(id);
      if (seenOrders.has(id)) continue;
      seenOrders.add(id);
      const created = Number(x.createdAt);
      if (created >= startedAtS) discovery.record("order", Math.max(0, nowS - created) * 1000);
    }
    for (const id of seenOrders) if (!current.has(id)) seenOrders.delete(id);
    // Forget crossings of positions and orders that are gone.
    const live = new Set([...view.positions.map((v) => `liq:${v.key.toLowerCase()}`), ...view.orders.map((x) => `o:${x.id}`)]);
    for (const id of crossing.keys()) if (!live.has(id) && !inflight.has(id)) crossing.delete(id);
  }

  // ─── prices ───
  /** Leg of feed `f` at the current median, or null (no usable quote, or a band wider than the engine accepts). */
  function liveLeg(f) {
    const q = prices?.quote(f);
    if (!q) return null;
    const { price, conf, mid } = quoteToPrice(f, q.bid, q.ask);
    if (conf * 10_000n > price * maxConfBps) return { wide: true };
    return { ...legOf(f, price, conf), midF: mid };
  }

  /** The price the engine will see for `m`: with fresh legs (signed into the transaction), or the stored price
   *  (settled markets, executors, no usable quotes) with no update. */
  function priceNow(m) {
    if (m.market.settlementPrice !== 0n) return m.hasPrice ? { px: m.price, legs: null, pt: Number(m.price.publishTime) } : null;
    if (prices && prices.ok()) {
      const feeds = feedsOf(m);
      const legs = feeds.map(liveLeg);
      if (feeds.length && legs.every((l) => l && !l.wide)) return { px: marketPx(m, legs), legs, pt: null };
    }
    return m.hasPrice ? { px: m.price, legs: null, pt: Number(m.price.publishTime) } : null;
  }

  // ─── what is due ───
  const crossing = new Map(); // "liq:<key>" | "o:<id>" -> when the keeper first saw it due (ms)
  const inflight = new Set();

  // v3.3: the earliest end of a minimum hold an exit waits for. Chain time turns with the wall clock's seconds
  // (clock()), so the urgent path runs again just after the turn of the second in which it reaches `holdUntil`; a
  // wake-up that comes early (the chain's clock behind) finds the exit still held and sets the next one.
  let holdTimer = null;
  let holdWakeAt = Infinity;
  function holdEnds(holdUntil) {
    if (stopping) return;
    const t = Date.now();
    const at = (Math.floor(t / 1000) + Math.max(1, holdUntil - clock().chainNow)) * 1000 + 5;
    if (at >= holdWakeAt) return;
    clearTimeout(holdTimer);
    holdWakeAt = at;
    holdTimer = setTimeout(() => {
      holdTimer = null;
      holdWakeAt = Infinity;
      scheduleUrgent();
    }, at - t);
    holdTimer.unref?.();
  }

  /** Can order `x` fill now in market `m` at price `p` stamped `pt`? Mirrors PerpEngine.executeOrder's checks. */
  function fillable(x, m, p, pt, chainNow, liqKeys) {
    if (isExpired(x, chainNow)) return false; // swept by the slow loop instead
    const atMid = fillsAtMid(m);
    const pos = book.posBy.get(x.trader.toLowerCase() + x.priceId.toLowerCase());
    // Open orders (limit, stop-entry) add to a position on the same side; the engine refuses the other side.
    const opens = x.orderType === 0 || x.orderType === 4;
    if (opens) {
      if (pos && pos.position.isLong !== x.isLong) return false;
      if (Number(m.market.expiry) && chainNow >= Number(m.market.expiry)) return false;
    } else if (!pos || liqKeys.has(pos.key.toLowerCase()) || inflight.has(`liq:${pos.key.toLowerCase()}`)) return false;
    else if (inHold(pos, chainNow)) {
      // v3.3: an exit (close, take-profit, stop-loss) inside its position's minimum hold reverts HoldNotOver, and
      // fills go out unsimulated: it is not due until the hold ends, and the book is checked again the second it
      // does. Liquidations never come through here.
      holdEnds(Number(pos.holdUntil));
      return false;
    }
    if (m.market.settlementPrice === 0n) {
      if (pt < Number(x.createdAt)) return false;
      if (pos && pt <= Number(pos.position.openedAt)) return false;
    }
    if (!triggered(x.orderType, pos && !opens ? pos.position.isLong : x.isLong, x.triggerPrice, p.px, atMid)) return false;
    // A fill through one of its own brackets would close at once: the engine leaves such an order resting.
    if (opens && gapsBracket(x, p.px, atMid)) return false;
    return true;
  }

  /**
   * Checks `markets` at the latest prices. Records when each liquidation or fill first became due, forgets the ones
   * that no longer are, and returns what can be sent now (not in flight, not backing off).
   */
  function due(markets) {
    const out = { liqs: [], fills: [] };
    if (!book) return out;
    const t = Date.now();
    const c = clock();
    for (const m of markets) {
      const id = m.id.toLowerCase();
      const positions = book.posByMarket.get(id) ?? [];
      const orders = book.ordByMarket.get(id) ?? [];
      if (positions.length === 0 && orders.length === 0) continue;
      const p = priceNow(m);
      if (!p) continue;
      const pt = p.pt ?? stampTime(c.chainNow, c.wallSec, newestFor(feedsOf(m)));
      const liqKeys = new Set();
      if (m.market.settlementPrice === 0n) {
        for (const v of positions) {
          const key = v.key.toLowerCase();
          const cid = `liq:${key}`;
          if (isLiquidatable(v.position.isLong, v.liquidationPrice, p.px.mid)) {
            liqKeys.add(key);
            if (!crossing.has(cid)) crossing.set(cid, t);
            if (!inflight.has(cid) && ready(cid)) out.liqs.push({ m, v, cid, p });
          } else if (!inflight.has(cid)) crossing.delete(cid);
        }
      }
      for (const x of orders) {
        const cid = `o:${x.id}`;
        if (fillable(x, m, p, pt, c.chainNow, liqKeys)) {
          if (!crossing.has(cid)) crossing.set(cid, t);
          if (!inflight.has(cid) && ready(cid)) out.fills.push({ m, x, cid, p });
        } else if (!inflight.has(cid)) crossing.delete(cid);
      }
    }
    return out;
  }

  // ─── the urgent path: liquidate and fill at once, with the price in the same transaction ───
  let urgentQueued = false;
  const jobs = new Set();
  function scheduleUrgent() {
    if (urgentQueued || stopping) return;
    urgentQueued = true;
    // After the I/O already queued (other venues' quotes of the same move), so one run sees them all.
    setImmediate(() => {
      urgentQueued = false;
      runUrgent().catch((e) => {
        count(stats.errors, "urgent");
        stats.lastError = `urgent: ${short(e)}`;
      });
    });
  }

  let urgentRetry = null;
  async function runUrgent() {
    if (!book || stopping) return;
    const c = await clockForStamp();
    const { liqs, fills } = due(book.markets);
    if (liqs.length === 0 && fills.length === 0) return;
    // Each feed's update is stamped strictly after what the oracle holds or will hold for it, at most a second
    // ahead of the chain. A feed that already used that second this second cannot take a newer price until the
    // clock turns: its items wait for the turn (sent now, they would run on the older price and fail).
    const ptOf = new Map();
    const stampOf = (f) => {
      if (!ptOf.has(f.key)) ptOf.set(f.key, stampTime(c.chainNow, c.wallSec, newestFor([f])));
      return ptOf.get(f.key);
    };
    const fresh = (f) => stampOf(f) > newestFor([f]);
    const signed = new Map();
    const sign = (l) => {
      if (!signed.has(l.f.key)) signed.set(l.f.key, signUpdate(publisher.account, chainId, oracle, l.f, l.price, l.conf, stampOf(l.f)));
      return signed.get(l.f.key);
    };
    // The legs an item runs on now: a fresh price where the feed can take one, else the newest one broadcast (null
    // when there is none to reuse).
    const legsNow = (it) => {
      const out = [];
      for (const l of it.p.legs ?? []) {
        if (fresh(l.f)) out.push({ ...l, pt: stampOf(l.f) });
        else {
          const s = lastSigned.get(l.f.key);
          if (!s || s.pt < newestFor([l.f])) return null;
          out.push({ ...s.leg, pt: s.pt, data: s.data });
        }
      }
      return out;
    };
    // Items whose feeds are all fresh go as planned. The others go now only if they are due at the reused price
    // too (a market order is; a stop just crossed is not), and otherwise wait for the turn of the second.
    let waiting = 0;
    const goNow = (items, dueAt) =>
      items.filter((it) => {
        if ((it.p.legs ?? []).every((l) => fresh(l.f))) return true;
        const legs = legsNow(it);
        if (legs && dueAt(it, { px: marketPx(it.m, legs), legs })) {
          it.p = { ...it.p, legs };
          return true;
        }
        waiting += 1;
        return false;
      });
    const updatesOf = async (items) => {
      const legs = new Map();
      for (const it of items) for (const l of it.p.legs ?? []) legs.set(l.f.key, l.data ? l : { ...l, pt: stampOf(l.f) });
      const list = [...legs.values()];
      await Promise.all(list.map(async (l) => (l.data ??= await sign(l))));
      return { legs: list, data: list.map((l) => l.data) };
    };
    // Liquidations first, in batches; then each fill on a position not being liquidated.
    const liqKeys = new Set(liqs.map((x) => x.v.key.toLowerCase()));
    const liqNow = goNow(liqs, (it, p) => isLiquidatable(it.v.position.isLong, it.v.liquidationPrice, p.px.mid));
    const fillsNow = goNow(fills, (it, p) => fillable(it.x, it.m, p, Math.min(...p.legs.map((l) => l.pt)), c.chainNow, liqKeys));
    // Claimed before the first await below, so a run started by the next quote cannot send them a second time;
    // whatever this run does not hand to fire() is released at the end.
    const claimed = new Set([...liqNow, ...fillsNow].map((it) => it.cid));
    for (const id of claimed) inflight.add(id);
    const go = (job) => {
      for (const id of job.ids) claimed.delete(id);
      fire(job);
    };
    // Sent at once only when every item carries its price (fresh or reused): one that acts on the price already
    // stored (an executor, a publisher without usable quotes) cannot know it is still there, so it is simulated.
    const fixed = (items, n) => (o.urgentPresimulate || items.some((it) => !it.p.legs) ? undefined : BigInt(n));
    try {
      for (let i = 0; i < liqNow.length; i += o.batchSize) {
        const batch = liqNow.slice(i, i + o.batchSize);
        const upd = await updatesOf(batch);
        go({ kind: "liquidation", ids: batch.map((x) => x.cid), functionName: "liquidateBatch", args: [batch.map((x) => x.v.key), upd.data], legs: upd.legs, priority: PRIORITY.liquidation, gas: fixed(batch, o.urgentGasLiquidation + o.urgentGasPerKey * batch.length) });
      }
      for (const f of fillsNow) {
        const pos = book.posBy.get(f.x.trader.toLowerCase() + f.x.priceId.toLowerCase());
        if (pos && liqKeys.has(pos.key.toLowerCase()) && f.x.orderType !== 0 && f.x.orderType !== 4) continue;
        const upd = await updatesOf([f]);
        go({ kind: "fill", ids: [f.cid], orderId: f.x.id, functionName: "executeOrder", args: [f.x.id, upd.data], legs: upd.legs, priority: PRIORITY.fill, gas: fixed([f], o.urgentGasFill) });
      }
    } finally {
      for (const id of claimed) inflight.delete(id);
    }
    if (waiting > 0 && !urgentRetry) {
      stats.waitedForSecond = (stats.waitedForSecond ?? 0) + waiting;
      urgentRetry = setTimeout(() => {
        urgentRetry = null;
        scheduleUrgent();
      }, 1_010 - (Date.now() % 1_000));
      urgentRetry.unref?.();
    }
  }

  // Simulations in flight at once (a burst of fills must not flood a rate-limited RPC); held until broadcast.
  const urgentGate = makeGate(o.urgentConcurrency ?? 6);

  function fire(job) {
    for (const id of job.ids) inflight.add(id);
    const run = (async () => {
      let held = false;
      const letGo = () => {
        if (held) urgentGate.release();
        held = false;
      };
      let landed = () => {};
      try {
        await urgentGate.acquire();
        held = true;
        const r = await send(keeper, engine, perpEngineAbi, job.functionName, job.args, null, {
          priority: job.priority,
          gas: job.gas,
          onSent: () => {
            letGo();
            for (const l of job.legs) {
              noteSigned(l.f.key, l.pt);
              noteBroadcast(l, l.pt, l.data);
            }
            landed = flying(job.legs);
          },
        });
        letGo();
        landed();
        if (!r) {
          for (const id of job.ids) defer(id);
          return;
        }
        noteGas(job.functionName, r);
        const done = new Set();
        if (job.kind === "liquidation") {
          for (const ev of parseEventLogs({ abi: perpEngineAbi, logs: r.receipt.logs, eventName: "PositionLiquidated" })) {
            if (ev.address.toLowerCase() === engine.toLowerCase()) done.add(`liq:${ev.args.key.toLowerCase()}`);
          }
          stats.liquidated += done.size;
        } else {
          done.add(job.ids[0]);
          stats.executed += 1;
        }
        const took = [];
        for (const id of job.ids) {
          const at = crossing.get(id);
          if (done.has(id)) {
            if (at !== undefined) {
              latency.record(job.kind, r.confirmedAt - at, r.sentAt - at);
              took.push(`${r.sentAt - at}/${r.confirmedAt - at}`);
            }
            crossing.delete(id);
            backoff.delete(id);
          } else defer(id); // in the batch, but it did not qualify on-chain (margin added, closed, funding)
        }
        if (job.kind === "liquidation" && done.size) log("liquidate", `${done.size} at ${job.legs.map((l) => `${l.f.key} ${Number(l.midF.toPrecision(10))}`).join(", ") || "the stored price"}: crossing to broadcast/receipt ${took.join(" ")} ms`);
        // The transaction carried these prices: the oracle holds them now (unless something newer landed first).
        for (const l of job.legs) notePublished(l.f.key, l.pt, l.midF);
        // Out of the book until the next refresh shows what changed.
        const gone = new Set([...done].filter((id) => id.startsWith("liq:")).map((id) => id.slice(4)));
        if (gone.size > 0) {
          for (const [mid, list] of book.posByMarket) book.posByMarket.set(mid, list.filter((v) => !gone.has(v.key.toLowerCase())));
          for (const [k, v] of book.posBy) if (gone.has(v.key.toLowerCase())) book.posBy.delete(k);
        }
        if (job.orderId !== undefined) for (const [mid, list] of book.ordByMarket) book.ordByMarket.set(mid, list.filter((x) => x.id !== job.orderId));
        bookDirty = true;
      } finally {
        letGo();
        landed();
        for (const id of job.ids) inflight.delete(id);
      }
    })();
    jobs.add(run);
    run.finally(() => jobs.delete(run));
  }

  // ─── price pushes ───
  let publishing = null;
  let publishAgain = false;
  let retryTimer = null;
  const forced = new Set();

  /** A market readers are watching: open interest, a position or an order in it. */
  const activeMarket = (m) => {
    const id = m.id.toLowerCase();
    return BigInt(m.market.longOi ?? 0n) > 0n || BigInt(m.market.shortOi ?? 0n) > 0n || (book.posByMarket.get(id)?.length ?? 0) > 0 || (book.ordByMarket.get(id)?.length ?? 0) > 0;
  };

  /** Feeds to push now (for readers; liquidations and fills carry their own): the feeds of active markets past the
   *  heartbeat or on a market that moved past its threshold, any feed past the idle heartbeat, and the feeds in
   *  `force`d; only feeds with a usable quote. */
  function dueFeeds(chainNow, markets, heartbeat = true) {
    const out = new Set();
    const live = new Map();
    const liveMid = (f) => {
      if (!live.has(f.key)) {
        const q = prices.quote(f);
        live.set(f.key, q ? (q.bid + q.ask) / 2 : null);
      }
      return live.get(f.key);
    };
    if (heartbeat) {
      const active = new Set();
      for (const m of book.markets) if (m.market.settlementPrice === 0n && activeMarket(m)) for (const f of feedsOf(m)) active.add(f.key);
      for (const f of FEEDS) {
        const cur = published.get(f.key);
        const every = active.has(f.key) ? o.heartbeatSeconds : o.idleHeartbeatSeconds;
        if ((!cur || chainNow - cur.publishTime >= every) && liveMid(f)) out.add(f.key);
      }
    }
    for (const m of markets) {
      if (m.market.settlementPrice !== 0n || !activeMarket(m)) continue;
      const feeds = feedsOf(m);
      if (feeds.length === 0) continue;
      const now = marketMid(m, feeds.map(liveMid));
      if (!now) continue;
      const then = marketMid(m, feeds.map((f) => inFlightMid.get(f.key)?.mid ?? published.get(f.key)?.mid));
      const moved = then ? Math.abs(now / then - 1) * 1e4 : Infinity;
      if (moved >= moveBpsFor(m, o)) for (const f of feeds) out.add(f.key);
    }
    for (const k of forced) if (liveMid(FEEDS.find((f) => f.key === k))) out.add(k);
    return out;
  }

  async function publishOnce() {
    if (!book || !prices?.ok()) return false;
    const c = await clockForStamp();
    const want = dueFeeds(c.chainNow, book.markets);
    forced.clear();
    if (want.size === 0) return false;
    const feeds = FEEDS.filter((f) => want.has(f.key));
    const pt = stampTime(c.chainNow, c.wallSec, newestFor(feeds), false);
    const updates = [];
    let later = false;
    for (const f of feeds) {
      const q = prices.quote(f);
      if (!q) continue;
      const { price, conf, mid } = quoteToPrice(f, q.bid, q.ask);
      // The engine refuses prices with a wider confidence; publishing them only buys reverts.
      if (conf * 10_000n > price * maxConfBps) {
        count(stats.wideFeeds, f.key);
        continue;
      }
      // The oracle holds a price stamped this second already (a liquidation or fill just carried one): a push now
      // would be ignored, so it goes out at the turn of the second.
      if (pt <= Math.max(published.get(f.key)?.publishTime ?? 0, signedAt.get(f.key) ?? 0)) {
        later = true;
        continue;
      }
      updates.push({ f, mid, price, conf, data: await signUpdate(publisher.account, chainId, oracle, f, price, conf, pt) });
    }
    if (later && !retryTimer) {
      retryTimer = setTimeout(() => {
        retryTimer = null;
        requestPublish();
      }, 1_020 - (Date.now() % 1_000));
      retryTimer.unref?.();
    }
    if (updates.length === 0) return false;
    let landed = () => {};
    const r = await send(publisher, oracle, publisherOracleAbi, "updatePriceFeeds", [updates.map((u) => u.data)], null, {
      priority: PRIORITY.publish,
      estimateOnly: true,
      onSent: () => {
        for (const u of updates) {
          noteSigned(u.f.key, pt);
          noteBroadcast({ ...legOf(u.f, u.price, u.conf), midF: u.mid }, pt, u.data);
        }
        landed = flying(updates.map((u) => ({ f: u.f, midF: u.mid })));
      },
    });
    landed();
    if (!r) return false;
    noteGas("updatePriceFeeds", r);
    for (const u of updates) notePublished(u.f.key, pt, u.mid);
    stats.pushes += 1;
    stats.feedsPushed += updates.length;
    publishRate.hit();
    return true;
  }

  /** Pushes what is due (and the feeds in `force`); one push at a time, re-run at once when more became due
   *  meanwhile. Resolves once the pushes it covers have landed. */
  function requestPublish(force) {
    if (!publisher || stopping) return Promise.resolve(false);
    if (force) for (const k of force) forced.add(k);
    if (publishing) {
      publishAgain = true;
      return publishing;
    }
    publishing = (async () => {
      let any = false;
      try {
        do {
          publishAgain = false;
          any = (await publishOnce()) || any;
        } while (publishAgain && !stopping);
      } catch (e) {
        count(stats.errors, "publish");
        stats.lastError = `publish: ${short(e)}`;
      } finally {
        publishing = null;
      }
      return any;
    })();
    return publishing;
  }

  // ─── the event path: a venue's quote changed ───
  function onFeed(key) {
    if (!book || stopping) return;
    const markets = book.feedMarkets.get(key);
    if (!markets) return;
    const d = due(markets);
    // A liquidation or fill carries this price on-chain itself: no push for it, and the lane stays free for it.
    if (d.liqs.length || d.fills.length) {
      scheduleUrgent();
      return;
    }
    if (publishing) publishAgain = publishAgain || dueFeeds(clock().chainNow, markets, false).size > 0;
    else if (prices.ok() && dueFeeds(clock().chainNow, markets, false).size > 0) requestPublish();
  }

  // ─── every second: the median's noise, the volatility signal and the guard ───
  const noise = makeNoiseMeter();
  const signals = new Map(Object.entries(g.normalVol).map(([k, v]) => [k, makeVolSignal({ annualVol: v, etaBp: g.etaBp, halfLifeS: g.halfLifeS, theta: g.theta, jumpSigmas: g.jumpSigmas })]));
  const lastMove = new Map();
  const feedSeenAt = new Map();
  const guardCtl = g.enabled && prices ? makeGuardController({ cap: g.cap, holdS: g.holdS, rearmS: g.rearmS, cooldownS: g.cooldownS }) : null;
  // Markets seen listed above the cap stay guarded (an armed cap must be cleared even if the engine reports it).
  const guarded = new Map();
  let lastTickAt = Date.now();
  let sampler = null;

  function sampleSecond() {
    const t = Date.now();
    for (const f of FEEDS) {
      const q = prices.quote(f);
      const mid = q ? (q.bid + q.ask) / 2 : null;
      noise.sample(f.key, mid, t);
      if (mid) feedSeenAt.set(f.key, t);
      const sig = signals.get(f.key);
      if (sig) lastMove.set(f.key, sig.sample(mid, t));
    }
    if (guardCtl && book) runGuard(t);
  }

  function runGuard(t) {
    for (const sym of g.markets) {
      const m = book.markets.find((x) => x.market.symbol === sym);
      const f = m && FEED_BY_ID.get(m.market.feedId.toLowerCase());
      if (!m || !f || m.market.settlementPrice !== 0n) continue;
      if (Number(m.market.maxLeverage) > g.cap) guarded.set(m.id, { id: m.id, symbol: sym, feed: f.key });
    }
    const markets = [...guarded.values()];
    if (markets.length === 0) return;
    const hot = hotReasons({ markets, signals, lastMove, feedSeenAt, latency: latency.summary(undefined, g.latencyWindowS * 1000), lastTickAt, now: t, latencyP95Ms: g.latencyP95Ms, latencyMin: g.latencyMin, stallMs: g.stallMs });
    const chainNow = clock().chainNow;
    for (const action of guardCtl.plan({ markets, hot, chainNow })) {
      const call = action.kind === "arm" ? guardCalls.arm(action.m.id, action.cap, action.until, chainNow) : guardCalls.clear(action.m.id);
      const run = (async () => {
        const r = await send(guardian ?? keeper, engine, GUARD_ABI, call.functionName, call.args, null, { priority: PRIORITY.liquidation });
        guardCtl.done(action, Boolean(r));
        if (!r) return;
        stats.guard ??= { armed: 0, cleared: 0 };
        if (action.kind === "arm") {
          stats.guard.armed += 1;
          log("guard", `new opens on ${action.m.symbol} capped at ${action.cap}x until ${action.until} (${action.reasons.join(", ")})`);
        } else {
          stats.guard.cleared += 1;
          log("guard", `cap on ${action.m.symbol} cleared`);
        }
      })();
      jobs.add(run);
      run.finally(() => jobs.delete(run));
    }
  }

  // ─── the slow loop: settlement, add-ons, expiry sweeps, epochs, gas ───
  let slowRunning = false;
  let lastSlow = 0;
  const lastBackground = new Map();
  function maybeSlow() {
    if (slowRunning || stopping || Date.now() - lastSlow < o.slowTickMs) return;
    slowRunning = true;
    lastSlow = Date.now();
    const run = slowWork()
      .catch((e) => {
        count(stats.errors, "slow");
        stats.lastError = `slow: ${short(e)}`;
      })
      .finally(() => {
        slowRunning = false;
        lastSlow = Date.now();
      });
    jobs.add(run);
    run.finally(() => jobs.delete(run));
  }

  async function refreshRisk() {
    lastRisk = Date.now();
    maxConfBps = await pub.readContract({ address: engine, abi: perpEngineAbi, functionName: "maxConfBps" }).catch(() => maxConfBps);
    maxPriceAge = Number(await pub.readContract({ address: engine, abi: perpEngineAbi, functionName: "maxPriceAge" }).catch(() => BigInt(maxPriceAge)));
  }

  /** Signed price for a slow-loop call that takes an update (settleMarket). */
  async function signedPrice(m) {
    const p = priceNow(m);
    if (!p) return null;
    if (!p.legs) return { px: p.px, upd: [], pt: p.pt };
    const c = await clockForStamp();
    const pt = stampTime(c.chainNow, c.wallSec, newestFor(p.legs.map((l) => l.f)));
    return { px: p.px, pt, upd: await Promise.all(p.legs.map((l) => signUpdate(publisher.account, chainId, oracle, l.f, l.price, l.conf, pt))) };
  }

  async function slowWork() {
    if (Date.now() - lastRisk > 60_000) await refreshRisk();
    await topUp();
    if (Date.now() - lastBalances >= (o.balanceEveryMs ?? 60_000)) {
      await sampleBalances();
      await checkGas();
    }
    const view = book;
    if (view) {
      const chainNow = clock().chainNow;
      // Dated markets: fix the settlement price (a price published at or after expiry), then close what is left.
      for (const m of view.markets) {
        const exp = Number(m.market.expiry);
        if (!exp || chainNow < exp) continue;
        if (m.market.settlementPrice === 0n) {
          if (chainNow < exp + o.settleMarketDelaySeconds) continue;
          const p = await signedPrice(m);
          if (!p || p.pt < exp) continue;
          const r = await send(keeper, engine, perpEngineAbi, "settleMarket", [m.id, p.upd], `settle:${m.id}`);
          if (r) {
            stats.settledMarkets += 1;
            bookDirty = true;
          }
          continue;
        }
        // Leave traders time to close at the settlement price themselves before sweeping what is left.
        const seen = settledSeen.get(m.id) ?? settledSeen.set(m.id, Date.now()).get(m.id);
        if (Date.now() - seen < o.settlePositionsDelaySeconds * 1000) continue;
        const keys = view.positions.filter((v) => v.position.priceId.toLowerCase() === m.id.toLowerCase() && ready(v.key)).map((v) => v.key);
        for (let i = 0; i < keys.length; i += o.batchSize) {
          const batch = keys.slice(i, i + o.batchSize);
          const r = await send(keeper, engine, perpEngineAbi, "settlePositions", [batch], `settleP:${batch[0]}`);
          if (r) {
            stats.settledPositions += batch.length;
            bookDirty = true;
          }
        }
      }
      // Trailing stops (the TrailingStops add-on): move the stops whose trail has moved far enough.
      if (addresses.trailingStops) {
        try {
          await trail(view);
        } catch (e) {
          count(stats.errors, "trail");
          stats.lastError = `trail: ${short(e)}`;
        }
      }
      // TWAP orders (the TwapOrders add-on): place the slices that are due.
      if (addresses.twapOrders) {
        try {
          await twap(view);
        } catch (e) {
          count(stats.errors, "twap");
          stats.lastError = `twap: ${short(e)}`;
        }
      }
      // Strategies (the Strategies add-on): samples, and the orders that move positions to their signals.
      if (addresses.strategies) {
        try {
          await strategies(view);
        } catch (e) {
          count(stats.errors, "strategies");
          stats.lastError = `strategies: ${short(e)}`;
        }
      }
      // Expired orders: anyone may remove them and earns each one's execution fee (the rest of its escrow goes back
      // to its trader).
      const expired = view.orders.filter((x) => isExpired(x, chainNow)).map((x) => x.id);
      for (let i = 0; i < expired.length; i += o.batchSize) {
        const batch = expired.slice(i, i + o.batchSize);
        const r = await send(keeper, engine, perpEngineAbi, "cancelExpired", [batch], `exp:${batch[0]}`);
        if (r) {
          stats.expired = (stats.expired ?? 0) + batch.length;
          bookDirty = true;
        }
      }
      // Vault epoch.
      if (o.settleEpochs) {
        const [last, len] = await Promise.all([
          pub.readContract({ address: vault, abi: houseVaultAbi, functionName: "lastEpochTime" }),
          pub.readContract({ address: vault, abi: houseVaultAbi, functionName: "epochLength" }),
        ]);
        if (chainNow >= Number(last + len)) {
          const r = await send(keeper, vault, houseVaultAbi, "settleEpoch", [], "epoch");
          if (r) stats.epochs += 1;
        }
      }
    }
    // Work the caller hands over (the gas sponsor), at its own cadence, after the above so it never races it for the
    // funder's nonce.
    for (const b of background) {
      if (Date.now() - (lastBackground.get(b.name) ?? 0) < b.everyMs) continue;
      lastBackground.set(b.name, Date.now());
      await b.run().catch((e) => log(b.name, "failed:", short(e)));
    }
  }

  /** Age in seconds of the price the engine stores for market `m` (its older leg), as far as the keeper knows. */
  function storedAge(m, chainNow) {
    const feeds = feedsOf(m);
    if (publisher && feeds.length) {
      const pt = Math.min(...feeds.map((f) => published.get(f.key)?.publishTime ?? 0));
      return pt ? chainNow - pt : Infinity;
    }
    return m.hasPrice ? chainNow - Number(m.price.publishTime) : Infinity;
  }

  /**
   * Pokes the trails whose stop would move by at least `trailStepBps` of its level (or that have no stop yet, or
   * whose position is gone, which clears them), in batches. `pending()` is the contract's own answer, so the
   * keeper never sends a poke that does nothing.
   */
  async function trail(view) {
    const ts = addresses.trailingStops;
    const abi = ABIS.trailingStopsAbi;
    if (!abi) return;
    const n = await pub.readContract({ address: ts, abi, functionName: "trailCount" });
    if (n === 0n) return;
    const posBy = new Map(view.positions.map((v) => [v.position.trader.toLowerCase() + v.position.priceId.toLowerCase(), v.position]));
    const stopOf = new Map(view.orders.filter((x) => x.orderType === 2).map((x) => [x.id, x.triggerPrice]));
    const todo = [];
    for (let at = 0n; at < n; at += PAGE) {
      const [accounts, markets, trails] = await pub.readContract({ address: ts, abi, functionName: "getTrails", args: [at, PAGE] });
      for (let i = 0; i < accounts.length; i += 1) {
        const id = `trail:${accounts[i]}:${markets[i]}`;
        if (!ready(id)) continue;
        const pos = posBy.get(accounts[i].toLowerCase() + markets[i].toLowerCase());
        if (!pos || pos.isLong !== trails[i].isLong) {
          todo.push({ account: accounts[i], market: markets[i], id });
          continue;
        }
        const level = await pub.readContract({ address: ts, abi, functionName: "pending", args: [accounts[i], markets[i]] });
        if (level === 0n) continue;
        // An account that no longer lets the contract act would refuse every move: do not spend gas on it.
        const [expiry] = await pub.readContract({ address: accounts[i], abi: ABIS.agentAccountAbi, functionName: "agents", args: [ts] });
        if (BigInt(expiry) <= BigInt(Math.floor(Date.now() / 1000))) {
          defer(id);
          continue;
        }
        const current = pos.slOrderId !== 0n ? stopOf.get(pos.slOrderId) : undefined;
        if (current && trailStepTooSmall(current, level, o.trailStepBps)) continue;
        todo.push({ account: accounts[i], market: markets[i], id });
      }
    }
    for (let i = 0; i < todo.length; i += o.batchSize) {
      const batch = todo.slice(i, i + o.batchSize);
      const r = await send(keeper, ts, abi, "poke", [batch.map((x) => x.account), batch.map((x) => x.market)], batch[0].id);
      if (r) {
        stats.trailed = (stats.trailed ?? 0) + batch.length;
        bookDirty = true;
      }
    }
  }

  /**
   * Pokes the TWAPs with a slice due, in batches. `due()` is the contract's own answer (interval passed, a usable
   * price, not holding the other side), so a poke always places or is refused; accounts that withdrew the
   * contract's approval, or that hold the other side, are skipped. Each slice is an ordinary keeper order, filled
   * like any other. A TWAP still not due after its market's price was refreshed backs off (no publish every tick).
   */
  async function twap(view) {
    const tw = addresses.twapOrders;
    const abi = ABIS.twapOrdersAbi;
    if (!abi) return;
    const n = await pub.readContract({ address: tw, abi, functionName: "twapCount" });
    if (n === 0n) return;
    const now = BigInt(Math.floor(Date.now() / 1000));
    const sides = new Map(view.positions.map((v) => [v.position.trader.toLowerCase() + v.position.priceId.toLowerCase(), v.position.isLong]));
    const candidates = [];
    for (let at = 0n; at < n; at += PAGE) {
      const [accounts, markets, twaps] = await pub.readContract({ address: tw, abi, functionName: "getTwaps", args: [at, PAGE] });
      for (let i = 0; i < accounts.length; i += 1) {
        const id = `twap:${accounts[i]}:${markets[i]}`;
        if (!ready(id) || BigInt(twaps[i].nextAt) > now) continue;
        // Slices wait while the account holds the other side (they could not fill).
        const held = sides.get(accounts[i].toLowerCase() + markets[i].toLowerCase());
        if (held !== undefined && held !== twaps[i].isLong) continue;
        const [expiry] = await pub.readContract({ address: accounts[i], abi: ABIS.agentAccountAbi, functionName: "agents", args: [tw] });
        if (BigInt(expiry) <= now) {
          defer(id);
          continue;
        }
        candidates.push({ account: accounts[i], market: markets[i], id });
      }
    }
    if (candidates.length === 0) return;
    // A poke reads the engine's stored price (no update rides along), which on a quiet venue is older than the
    // engine accepts between heartbeats: refresh the feeds of markets whose price has under 3 s of life left.
    const chainNow = Number((await pub.getBlock()).timestamp);
    const byId = new Map(view.markets.map((m) => [m.id.toLowerCase(), m]));
    const force = new Set();
    for (const c of candidates) {
      const m = byId.get(c.market.toLowerCase());
      if (!m || m.market.settlementPrice !== 0n) continue;
      if (storedAge(m, chainNow) >= maxPriceAge - 3) for (const f of feedsOf(m)) force.add(f.key);
    }
    if (force.size > 0 && prices?.ok()) await requestPublish(force);
    const todo = [];
    for (const c of candidates) {
      if (await pub.readContract({ address: tw, abi, functionName: "due", args: [c.account, c.market] })) todo.push(c);
      else defer(c.id);
    }
    for (let i = 0; i < todo.length; i += o.batchSize) {
      const batch = todo.slice(i, i + o.batchSize);
      const r = await send(keeper, tw, abi, "poke", [batch.map((x) => x.account), batch.map((x) => x.market)], batch[0].id);
      if (r) {
        stats.slices = (stats.slices ?? 0) + batch.length;
        bookDirty = true;
      }
    }
  }

  /**
   * Pokes the strategies with something to do (`strategyCandidate`, then the contract's own `due()`), in batches.
   * A poke samples, settles the strategy's last order, or places its next one, which is filled like any other
   * keeper order. Accounts that withdrew the contract's approval are skipped; markets whose stored price has under
   * 3 s of life left are refreshed first, as for TWAPs; a strategy still not due afterwards backs off.
   */
  async function strategies(view) {
    const sx = addresses.strategies;
    const abi = ABIS.strategiesAbi;
    if (!abi) return;
    const n = await pub.readContract({ address: sx, abi, functionName: "strategyCount" });
    if (n === 0n) return;
    const chainNow = Number((await pub.getBlock()).timestamp);
    const now = BigInt(chainNow);
    const posBy = new Map(view.positions.map((v) => [v.position.trader.toLowerCase() + v.position.priceId.toLowerCase(), v.position]));
    const approved = new Map();
    const candidates = [];
    for (let at = 0n; at < n; at += PAGE) {
      const [ids, list] = await pub.readContract({ address: sx, abi, functionName: "getStrategies", args: [at, PAGE] });
      for (let i = 0; i < ids.length; i += 1) {
        const id = `strategy:${ids[i]}`;
        if (!ready(id) || !strategyCandidate(list[i], now, posBy)) continue;
        const account = list[i].account;
        if (!approved.has(account)) {
          const [expiry] = await pub.readContract({ address: account, abi: ABIS.agentAccountAbi, functionName: "agents", args: [sx] });
          approved.set(account, BigInt(expiry) > now);
        }
        if (!approved.get(account)) {
          defer(id);
          continue;
        }
        candidates.push({ sid: ids[i], market: list[i].marketId, id });
      }
    }
    if (candidates.length === 0) return;
    const byId = new Map(view.markets.map((m) => [m.id.toLowerCase(), m]));
    const force = new Set();
    for (const c of candidates) {
      const m = byId.get(c.market.toLowerCase());
      if (!m || m.market.settlementPrice !== 0n) continue;
      if (storedAge(m, chainNow) >= maxPriceAge - 3) for (const f of feedsOf(m)) force.add(f.key);
    }
    if (force.size > 0 && prices?.ok()) await requestPublish(force);
    const todo = [];
    for (const c of candidates) {
      if (await pub.readContract({ address: sx, abi, functionName: "due", args: [c.sid] })) todo.push(c);
      else defer(c.id);
    }
    // An order costs a poke about 470k gas: smaller batches than the engine's.
    const size = Math.max(1, Math.min(o.batchSize, o.strategyBatchSize ?? 8));
    for (let i = 0; i < todo.length; i += size) {
      const batch = todo.slice(i, i + size);
      const r = await send(keeper, sx, abi, "poke", [batch.map((x) => x.sid)], batch[0].id);
      if (r) {
        stats.strategyPokes = (stats.strategyPokes ?? 0) + batch.length;
        bookDirty = true;
      }
    }
  }

  // ─── gas: balances, spend, runway ───
  const roles = [["publisher", publisher], ["keeper", keeper], ["guardian", guardian], ["funder", funder]].filter(([, w]) => w);
  const balances = new Map(); // address -> [{ t, wei }], a sample a minute over the last hour
  const toppedUp = []; // [{ t, wei }]
  const startedAt = Date.now();
  let lastBalances = 0;
  let nextTopUpAt = 0;
  let funderShort = false;
  const warned = new Set();
  const usd = (wei) => Number((Number(wei) / 1e18).toFixed(6));
  const latestBalance = (address) => balances.get(address.toLowerCase())?.at(-1)?.wei ?? null;

  async function sampleBalances() {
    lastBalances = Date.now();
    for (const a of new Set(roles.map(([, w]) => w.account.address.toLowerCase()))) {
      const wei = await pub.getBalance({ address: a });
      const list = balances.get(a) ?? balances.set(a, []).get(a);
      const t = Date.now();
      list.push({ t, wei });
      while (list.length > 1 && t - list[0].t > 3_660_000) list.shift();
    }
  }

  /** Native balance per role, gas spent over the last hour (scaled up while the keeper has run for less), and the
   *  days of gas left at that rate; the max-fee budget one push and one liquidation need. */
  async function gasReport() {
    const t = Date.now();
    const window = Math.max(60_000, Math.min(3_600_000, t - startedAt));
    const perHour = (wei) => (wei * 3_600_000n) / BigInt(window);
    const out = { roles: {}, total: null, pushNeedUsdc: null, liquidationNeedUsdc: null };
    const counted = new Set();
    let total = 0n;
    let spend = 0n;
    for (const [role, w] of roles) {
      const a = w.account.address.toLowerCase();
      const bal = latestBalance(a);
      let own = sender.spent(a);
      if (role === "funder") {
        // The funder's outflow by balance (top-ups, the gas sponsor's transfers and its own gas), less the top-ups,
        // which stay in the venue's keys.
        const list = balances.get(a) ?? [];
        const drop = list.length > 1 ? list[0].wei - list.at(-1).wei : 0n;
        const inside = toppedUp.filter((x) => t - x.t <= 3_600_000).reduce((s, x) => s + x.wei, 0n);
        if (drop - inside > own) own = drop - inside;
      }
      const rate = perHour(own);
      out.roles[role] = { address: w.account.address, balanceUsdc: bal === null ? null : usd(bal), spend1hUsdc: usd(rate), runwayDays: bal !== null && rate > 0n ? Number(((Number(bal) / Number(rate)) / 24).toFixed(2)) : null };
      if (counted.has(a)) continue;
      counted.add(a);
      if (bal !== null) total += bal;
      spend += rate;
    }
    out.total = { balanceUsdc: usd(total), spend1hUsdc: usd(spend), runwayDays: spend > 0n ? Number(((Number(total) / Number(spend)) / 24).toFixed(2)) : null };
    const push = (await fees(PRIORITY.publish)).maxFeePerGas;
    const urgent = (await fees(PRIORITY.liquidation)).maxFeePerGas;
    out.pushNeedUsdc = usd(withHeadroom(23_900n + 20_900n * BigInt(FEEDS.length)) * push);
    out.liquidationNeedUsdc = usd(BigInt(o.urgentGasLiquidation + o.urgentGasPerKey) * urgent);
    return out;
  }
  let lastGas = null;

  /** One clear warning line when a condition starts (gas for under 2 days, a key that cannot pay for its next
   *  transaction), and again only after it has cleared. */
  async function checkGas() {
    const r = await gasReport();
    lastGas = r;
    const conditions = [];
    // Only once there is an hour's worth of spend to go by, or 10 minutes of it.
    if (Date.now() - startedAt >= (o.runwayAfterMs ?? 600_000) && r.total.runwayDays !== null && r.total.runwayDays < (o.runwayWarnDays ?? 2)) conditions.push(["runway", `gas runway ${r.total.runwayDays} days: ${r.total.balanceUsdc} USDC across the venue's keys at ${r.total.spend1hUsdc} USDC an hour`]);
    if (r.roles.publisher?.balanceUsdc !== null && r.roles.publisher?.balanceUsdc < r.pushNeedUsdc) conditions.push(["publisher", `publisher ${r.roles.publisher.address} holds ${r.roles.publisher.balanceUsdc} USDC, under the ${r.pushNeedUsdc} USDC one push needs`]);
    if (r.roles.keeper?.balanceUsdc !== null && r.roles.keeper?.balanceUsdc < r.liquidationNeedUsdc) conditions.push(["keeper", `keeper ${r.roles.keeper.address} holds ${r.roles.keeper.balanceUsdc} USDC, under the ${r.liquidationNeedUsdc} USDC one liquidation needs`]);
    const now = new Set(conditions.map(([k]) => k));
    for (const [k, msg] of conditions) {
      if (warned.has(k)) continue;
      warned.add(k);
      warn(`WARNING ${msg}`);
    }
    for (const k of [...warned]) if (!now.has(k)) warned.delete(k);
  }

  async function topUp() {
    if (!funder || Date.now() < nextTopUpAt) return;
    nextTopUpAt = Date.now() + 300_000;
    const min = parseEther(String(o.minGas ?? 1));
    const amount = parseEther(String(o.topUp ?? 3));
    const self = funder.account.address.toLowerCase();
    for (const a of new Set([publisher, keeper, guardian].filter(Boolean).map((w) => w.account.address.toLowerCase()))) {
      if (a === self) continue;
      const bal = await pub.getBalance({ address: a });
      if (bal >= min) continue;
      const own = await pub.getBalance({ address: self });
      // A funder short of a full top-up still sends what it can spare (keeping a little for its own fee), so one
      // empty key does not stall while the funder holds enough for hundreds of pushes.
      const reserve = parseEther("0.05");
      const spare = own > reserve ? own - reserve : 0n;
      const send = spare < amount ? spare : amount;
      if (send < parseEther("0.25")) {
        // The funder itself is short: counted and said once, then a look every 30 minutes instead of every 5.
        if (!funderShort) {
          funderShort = true;
          count(stats.errors, "topUp");
          stats.lastError = `topUp: the funder ${funder.account.address} holds ${usd(own)} USDC, too little to top up ${a}`;
          warn(`WARNING ${stats.lastError}`);
        }
        nextTopUpAt = Date.now() + 1_800_000;
        return;
      }
      funderShort = false;
      try {
        await sender.transfer(funder, a, send);
        stats.topUps += 1;
        toppedUp.push({ t: Date.now(), wei: send });
        while (toppedUp.length && Date.now() - toppedUp[0].t > 3_600_000) toppedUp.shift();
        log("gas", `topped up ${a} with ${usd(send)} USDC${send < amount ? ` (all the funder could spare of ${o.topUp ?? 3})` : ""}`);
      } catch (e) {
        count(stats.errors, "topUp");
        stats.lastError = `topUp: ${short(e)}`;
      }
    }
  }

  // ─── the fast loop ───
  /** Opens the price streams and loads the book. */
  async function start() {
    if (prices) {
      prices.onUpdate?.((key) => onFeed(key));
      prices.start?.();
      prices.maybePoll?.();
      const t = Date.now();
      for (const f of FEEDS) feedSeenAt.set(f.key, t);
      lastTickAt = t;
      sampler = setInterval(sampleSecond, 1_000);
      sampler.unref?.();
    }
    await refreshRisk();
    try {
      noteHead(await pub.getBlock());
      await refreshBook();
      bookDirty = false;
      logCursor = head.number;
    } catch (e) {
      // The first tick tries again.
      stats.lastError = `book: ${short(e)}`;
    }
  }

  /**
   * One pass of the fast loop: the REST fallbacks that are due, the chain head, the engine's events since the last
   * pass (any event refreshes the book), a sweep of every market at the latest prices, heartbeats, and the slow
   * work when it is due (in the background).
   */
  async function tick() {
    stats.ticks += 1;
    tickRate.hit();
    if (prices) prices.maybePoll?.();
    const block = await pub.getBlock();
    noteHead(block);
    let refresh = !book || bookDirty || Date.now() - book.at >= o.bookRefreshMs || logCursor === null;
    if (!refresh && block.number > logCursor) {
      if (block.number - logCursor > 1_000n) refresh = true;
      else {
        try {
          const logs = await pub.getLogs({ address: publisher ? [engine] : [engine, oracle], fromBlock: logCursor + 1n, toBlock: block.number });
          if (logs.length > 0) refresh = true;
        } catch {
          refresh = true;
        }
      }
    }
    if (refresh) {
      bookDirty = false;
      try {
        await refreshBook();
      } catch (e) {
        bookDirty = true;
        throw e;
      }
    }
    logCursor = block.number;
    const d = due(book.markets);
    if (d.liqs.length || d.fills.length) scheduleUrgent();
    if (prices?.ok() && dueFeeds(Number(block.timestamp), book.markets).size > 0) requestPublish();
    maybeSlow();
    lastTickAt = Date.now();
    return { chainNow: Number(block.timestamp), positions: book.positions.length, orders: book.orders.length };
  }

  /** Closes the streams and waits (up to `waitMs`) for transactions already on their way. */
  async function stop(waitMs = 10_000) {
    stopping = true;
    clearInterval(sampler);
    clearTimeout(retryTimer);
    clearTimeout(urgentRetry);
    clearTimeout(holdTimer);
    prices?.stop?.();
    await Promise.race([Promise.allSettled([...jobs, publishing].filter(Boolean)), new Promise((r) => setTimeout(r, waitMs))]);
  }

  function health() {
    const t = Date.now();
    const c = clock();
    const all = latency.summary();
    const feeds = {};
    if (prices) {
      for (const f of FEEDS) {
        const q = prices.quote(f);
        const sources = {};
        for (const s of prices.sources ?? []) {
          const sq = s.keys && !s.keys.includes(f.key) ? undefined : s.quote(f);
          if (sq !== undefined) sources[s.name] = sq ? { ageMs: t - sq.at, via: sq.via ?? null } : null;
        }
        const onchain = published.get(f.key);
        feeds[f.key] = { ageMs: q ? t - q.at : null, sources, onchainAgeS: onchain ? c.chainNow - onchain.publishTime : null };
      }
    }
    return {
      latency: { windowS: Math.round(o.latencyWindowMs / 1000), liquidation: latency.summary("liquidation"), fill: latency.summary("fill"), all, discovery: discovery.summary("order") },
      slow: all.n > 0 && all.p95Ms > o.slowP95Ms,
      slowThresholdMs: o.slowP95Ms,
      rates: { ticksPerMin: tickRate.count(), publishesPerMin: publishRate.count() },
      feeds,
      // The median's 1 s microstructure noise per feed over the last hour (bp); the 5000x bands need <= 0.5 bp.
      noise: prices ? Object.fromEntries(FEEDS.map((f) => [f.key, noise.estimate(f.key)])) : null,
      guard: prices
        ? {
            enabled: Boolean(guardCtl),
            cap: g.cap,
            markets: guardCtl?.status() ?? {},
            signals: Object.fromEntries([...signals].map(([k, s]) => [k, s.state()])),
            latencyP95Ms: latency.summary(undefined, g.latencyWindowS * 1000).p95Ms,
            lastTickAgoMs: t - lastTickAt,
          }
        : null,
      streams: prices?.status?.() ?? null,
      lanes: sender.status(),
      // Native balance per role key, gas spent over the last hour and days of runway (refreshed every minute).
      gas: lastGas,
      gasUsed: Object.fromEntries(Object.entries(gasUsed).map(([k, v]) => [k, { n: v.n, avg: Math.round(v.sum / v.n), max: Math.round(v.max) }])),
      book: book ? { positions: book.positions.length, orders: book.orders.length, ageMs: t - book.at } : null,
    };
  }

  return { start, tick, stop, stats, health, krakenOk: () => Boolean(prices?.ok()), _internal: { onFeed, due, requestPublish, published, crossing, book: () => book } };
}

export const _test = { E18 };
