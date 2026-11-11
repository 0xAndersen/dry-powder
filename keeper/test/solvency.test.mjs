// The solvency snapshot (src/solvency.mjs): the arithmetic on a book worked out by hand, then the whole run against a
// mocked JSON-RPC client that answers from the same book (one block for every call, order pages, a feed the oracle
// has never had), the file it writes, and the runs that must leave the previous file alone.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { decodeFunctionData, encodeFunctionResult } from "viem";
import { engineLensAbi, houseVaultAbi, perpEngineAbi } from "../src/abi.mjs";
import { RpcError } from "../src/indexer.mjs";
import { SOURCES, bound, computeSolvency, marketSolvency, orderEscrow, readSolvency, runSolvency, settings } from "../src/solvency.mjs";

const ENGINE = "0x00000000000000000000000000000000000000e1";
const LENS = "0x00000000000000000000000000000000000000e2";
const VAULT = "0x00000000000000000000000000000000000000e3";
const USDC = "0x00000000000000000000000000000000000000e4";
const ORACLE = "0x00000000000000000000000000000000000000e5";
const BTC = "0xe62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43";
const ETH = "0xff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace";
const SOL = "0xef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d";
const ZERO32 = `0x${"0".repeat(64)}`;
const usd = (n) => BigInt(Math.round(n * 1e6));
const px = (n) => BigInt(n) * 10n ** 18n;
const units = (size, entry) => (size * 10n ** 36n) / entry;
const BLOCK = 1_234;
const TIME = 1_794_000_000;

// The book (the same one frontend/test/solvency.test.mjs works through):
//   BTC-USD at 101,000: longs 10,000 at 100,000 on 100 of margin (100x), shorts 4,000 at 100,000 on 400 (10x).
//   ETH-USD at 4,000:   longs 2,000 at 4,000 on 1,000 (2x), shorts 50,000 at 4,000 on 50 (1000x).
//   SOL-USD:            nothing open, and the oracle has never had a SOL price.
const market = (symbol, id, feedId, mid, book) => ({
  id,
  symbol,
  feedId,
  quoteFeedId: null,
  enabled: true,
  expiry: 0,
  feeMode: 0,
  maxOiPerSide: usd(2_000_000),
  longOi: 0n,
  shortOi: 0n,
  longUnits: 0n,
  shortUnits: 0n,
  longMargin: 0n,
  shortMargin: 0n,
  settlementPrice: 0n,
  hasPrice: mid > 0n,
  mid,
  publishTime: TIME - 2,
  ...book,
});
const btc = market("BTC-USD", BTC, BTC, px(101_000), {
  longOi: usd(10_000),
  longUnits: units(usd(10_000), px(100_000)),
  longMargin: usd(100),
  shortOi: usd(4_000),
  shortUnits: units(usd(4_000), px(100_000)),
  shortMargin: usd(400),
});
const eth = market("ETH-USD", ETH, ETH, px(4_000), {
  longOi: usd(2_000),
  longUnits: units(usd(2_000), px(4_000)),
  longMargin: usd(1_000),
  shortOi: usd(50_000),
  shortUnits: units(usd(50_000), px(4_000)),
  shortMargin: usd(50),
});
const sol = market("SOL-USD", SOL, SOL, px(180), {});

function book(over = {}) {
  return {
    block: BLOCK,
    blockTime: TIME,
    addresses: { engine: ENGINE, lens: LENS, vault: VAULT, usdc: USDC, oracle: ORACLE },
    vault: {
      totalHouseBalance: usd(100_000),
      totalAssets: usd(100_000) - usd(60),
      markedValue: usd(100_000) - usd(60),
      entryValue: usd(100_000),
      pendingStakerYield: usd(2),
      freeLiquidity: usd(100_000) - usd(60) - usd(1_500),
      totalShortfall: 0n,
      balance: usd(100_002) + 5n,
    },
    engine: {
      totalOpenInterest: usd(66_000),
      totalExposure: usd(7_500),
      maxOiToNavBps: 30_000n,
      maxProfitMultiple: 10n,
      reservedLiquidity: usd(1_500),
      unrealizedTraderPnl: usd(60),
      totalClaimable: usd(1),
      orderCount: 2n,
      positionCount: 4n,
      paused: false,
      maxPriceAge: 3n,
      balance: usd(1_550) + usd(50.375) + usd(1),
    },
    markets: [btc, eth, sol],
    orders: [
      // A limit long with a take-profit bracket: margin, fee budget, its own keeper fee and the bracket's.
      { orderType: 0, margin: usd(50), feeBudget: usd(0.075), executionFee: usd(0.1), takeProfit: px(110_000), stopLoss: 0n },
      // A take-profit on an open position: its keeper fee.
      { orderType: 1, margin: 0n, feeBudget: 0n, executionFee: usd(0.1), takeProfit: 0n, stopLoss: 0n },
    ],
    feeds: [
      { id: BTC, publishTime: TIME - 2 },
      { id: ETH, publishTime: TIME - 30 },
      { id: SOL, publishTime: null },
    ],
    ...over,
  };
}

test("each side is held between losing its margin and winning ten times it, as PerpEngineExt._bound", () => {
  assert.equal(bound(-usd(500), usd(100), 10n), -usd(100));
  assert.equal(bound(usd(5_000), usd(100), 10n), usd(1_000));
  assert.equal(bound(usd(12), usd(100), 10n), usd(12));
});

test("order escrow: an open order holds margin, fee budget and a keeper fee for itself and each bracket", () => {
  const b = book();
  assert.equal(orderEscrow(b.orders[0]), usd(50) + usd(0.075) + 2n * usd(0.1));
  assert.equal(orderEscrow(b.orders[1]), usd(0.1));
  assert.equal(orderEscrow({ ...b.orders[0], orderType: 4, stopLoss: px(90_000) }), usd(50) + usd(0.075) + 3n * usd(0.1), "a stop-entry with both brackets");
});

test("a market's worst case: each side's cap, and the worse of the two prices where one side reaches it", () => {
  const a = marketSolvency(btc, 10n);
  assert.equal(a.longCap, usd(1_000));
  assert.equal(a.shortCap, usd(4_000));
  assert.equal(a.worstNoOffsets, usd(5_000));
  // At 101,000 the 100x longs are up 1% of notional (100) and the 10x shorts down 1% (40).
  assert.equal(a.longPnl, usd(100));
  assert.equal(a.shortPnl, -usd(40));
  assert.equal(a.pnl, usd(60));
  // Longs reach their cap at 110,000, where the shorts have lost all 400 of their margin: 1,000 - 400 = 600. At 10x
  // the shorts cannot reach their cap; their worst is the price falling to zero: 4,000 won, the longs' 100 lost.
  assert.equal(a.worstNet, usd(3_900));
  assert.equal(a.worstSide, "short");
  assert.equal(a.worstPrice, 0n);

  const b = marketSolvency(eth, 10n);
  assert.equal(b.worstNoOffsets, usd(10_500));
  // The 2x longs win 10x their margin (10,000) at 24,000, where the 1000x shorts have lost their 50; the shorts' own
  // cap (500) comes at 3,960, where the longs are down 20.
  assert.equal(b.worstNet, usd(9_950));
  assert.equal(b.worstSide, "long");
  assert.equal(b.worstPrice, px(24_000));
  assert.equal(b.longExposure, usd(2_000), "exposure is open interest, or the capped profit where that is less");
  assert.equal(b.shortExposure, usd(500));
  assert.equal(b.netExposure, usd(1_500));
  assert.equal(b.sideCapUsedBps, 250n, "50,000 of a 2,000,000 side cap");

  const c = marketSolvency(sol, 10n);
  assert.deepEqual([c.worstNoOffsets, c.worstNet, c.worstSide, c.pnl], [0n, 0n, null, 0n]);
  assert.equal(marketSolvency({ ...btc, mid: 0n, hasPrice: false }, 10n).pnl, null, "no price: not marked, as the engine skips it");
  assert.equal(marketSolvency({ ...btc, mid: 0n, settlementPrice: px(110_000) }, 10n).longPnl, usd(1_000), "a settled market is marked at its settlement price");
});

test("the report: coverage of both worst cases, the book at current prices, exposure, reserves and feed ages", () => {
  const r = computeSolvency(book());
  assert.equal(r.verdict, "covered");
  assert.equal(r.assets, usd(100_000));
  assert.equal(r.worstNoOffsets, usd(15_500));
  assert.equal(r.worstNet, usd(13_850));
  assert.equal(r.coverageBps, 64_516n, "100,000 / 15,500, rounded down");
  assert.equal(r.netCoverageBps, 72_202n);
  assert.deepEqual([r.gapNoOffsets, r.gapNet], [0n, 0n]);
  assert.equal(r.current.traderPnl, usd(60));
  assert.equal(r.current.traderPnl, r.current.engineTraderPnl, "the rows add up to PerpEngine.unrealizedTraderPnl()");
  assert.equal(r.current.owedToWinners, usd(100));
  assert.equal(r.exposure.openInterestSum, r.exposure.totalOpenInterest);
  assert.equal(r.exposure.exposureSum, r.exposure.totalExposure);
  assert.equal(r.exposure.net, usd(4_500));
  assert.equal(r.exposure.reservedComputed, r.exposure.reservedLiquidity, "net exposure / 3, as PerpEngineExt.reservedLiquidity()");
  assert.equal(r.exposure.cap, (usd(99_940) * 30_000n) / 10_000n);
  assert.equal(r.exposure.capUsedBps, 250n);
  assert.equal(r.reserved.orderEscrow, usd(50.375));
  assert.deepEqual([r.reserved.openOrders, r.reserved.triggerOrders], [1, 1]);
  assert.equal(r.reserved.positionMargin, usd(1_550));
  assert.equal(r.reserved.engineBooks, r.reserved.engineBalance, "the engine holds exactly margins, escrow and deferred payments");
  assert.equal(r.reserved.vaultBalance - r.reserved.vaultBooks, 5n);
  assert.deepEqual(
    r.liveness.feeds.map((f) => f.age),
    [2, 30, null],
  );

  // Less in the vault: enough only once the losing side pays in, then not even that.
  assert.equal(computeSolvency(book({ vault: { ...book().vault, totalHouseBalance: usd(14_000) } })).verdict, "covered-net");
  const short = computeSolvency(book({ vault: { ...book().vault, totalHouseBalance: usd(10_000) } }));
  assert.equal(short.verdict, "short");
  assert.equal(short.gapNet, usd(3_850));
  assert.equal(short.coverageBps, 6_451n);
  const idle = computeSolvency(book({ markets: [sol] }));
  assert.deepEqual([idle.verdict, idle.coverageBps, idle.netCoverageBps], ["idle", null, null]);
});

// ─────────────────────────────── The run, against a mocked client ───────────────────────────────

const VIEW_MARKET = (m) => ({
  id: m.id,
  market: {
    enabled: m.enabled,
    invert: false,
    maxLeverage: 1000,
    feeMode: m.feeMode,
    lastFundingTime: BigInt(TIME - 100),
    expiry: BigInt(m.expiry),
    bandCount: 0,
    guardLeverage: 0,
    guardUntil: 0n,
    feedId: m.feedId,
    quoteFeedId: ZERO32,
    maxOiPerSide: m.maxOiPerSide,
    maxPositionSize: 0n,
    skewScale: usd(500_000),
    longOi: m.longOi,
    shortOi: m.shortOi,
    longUnits: m.longUnits,
    shortUnits: m.shortUnits,
    longMargin: m.longMargin,
    shortMargin: m.shortMargin,
    fundingIndex: 0n,
    settlementPrice: m.settlementPrice,
    symbol: m.symbol,
  },
  fundingRate: 0n,
  hasPrice: m.hasPrice,
  price: { mid: m.mid, bid: m.mid, ask: m.mid, publishTime: BigInt(m.publishTime) },
  bands: [],
  maxLeverageNow: 1000n,
});

const ORDER = (o) => ({
  trader: "0x000000000000000000000000000000000000a11c",
  priceId: BTC,
  orderType: o.orderType,
  isLong: true,
  createdAt: BigInt(TIME - 60),
  expiresAt: 0n,
  margin: o.margin,
  size: o.margin * 10n,
  triggerPrice: px(100_500),
  takeProfit: o.takeProfit,
  stopLoss: o.stopLoss,
  feeBudget: o.feeBudget,
  executionFee: o.executionFee,
});

const ORACLE_ABI = [
  {
    type: "function",
    name: "getPriceUnsafe",
    stateMutability: "view",
    inputs: [{ name: "id", type: "bytes32" }],
    outputs: [{ name: "price", type: "tuple", components: [{ name: "price", type: "int64" }, { name: "conf", type: "uint64" }, { name: "expo", type: "int32" }, { name: "publishTime", type: "uint256" }] }],
  },
];
const ERC20_ABI = [{ type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ name: "account", type: "address" }], outputs: [{ name: "", type: "uint256" }] }];

/**
 * A JSON-RPC client that answers every view from `world` (a book() input) and records each eth_call's block.
 * `lagging`: a node behind the head, which refuses calls at the latest block.
 */
function mockRpc(world, { chainId = 31337, fail = null, hang = false, lagging = false } = {}) {
  const blocks = [];
  const calls = [];
  const answer = (address, data) => {
    const to = address.toLowerCase();
    const abi = { [VAULT]: houseVaultAbi, [ENGINE]: perpEngineAbi, [LENS]: engineLensAbi, [USDC]: ERC20_ABI, [ORACLE]: ORACLE_ABI }[to];
    if (!abi) throw new RpcError(`no contract at ${to}`, -32000);
    const { functionName, args } = decodeFunctionData({ abi, data });
    calls.push(functionName);
    if (fail === functionName) throw Object.assign(new RpcError("execution reverted", 3), { final: true });
    const reply = (result) => encodeFunctionResult({ abi, functionName, result });
    if (to === VAULT) return reply(world.vault[functionName]);
    if (to === USDC) return reply(args[0].toLowerCase() === ENGINE ? world.engine.balance : world.vault.balance);
    if (to === ORACLE) {
      const feed = world.feeds.find((f) => f.id === args[0]);
      if (!feed || feed.publishTime === null) throw Object.assign(new RpcError("execution reverted: PriceFeedNotFound", 3), { final: true });
      return reply({ price: 1n, conf: 0n, expo: -8, publishTime: BigInt(feed.publishTime) });
    }
    // A single output that is an array goes in a list of its own (viem reads a bare array as the list of outputs).
    if (to === LENS && functionName === "getMarkets") return reply([world.markets.map(VIEW_MARKET)]);
    if (to === LENS && functionName === "getOrders") {
      const [offset, limit] = args.map(Number);
      const page = world.orders.slice(offset, offset + limit);
      return reply([page.map((_, i) => BigInt(offset + i + 1)), page.map(ORDER)]);
    }
    const engine = { usdc: USDC, pyth: ORACLE, ...world.engine };
    if (!(functionName in engine)) throw new RpcError(`unexpected call ${functionName}`, -32000);
    return reply(engine[functionName]);
  };
  return {
    blocks,
    calls,
    async call(method, params) {
      if (hang) return new Promise(() => {});
      if (method === "eth_chainId") return `0x${chainId.toString(16)}`;
      if (method === "eth_getBlockByNumber") {
        const n = params[0] === "latest" ? BLOCK : Number(BigInt(params[0]));
        return { number: `0x${n.toString(16)}`, timestamp: `0x${(TIME - (BLOCK - n)).toString(16)}` };
      }
      if (method === "eth_call") {
        blocks.push(params[1]);
        if (lagging && params[1] === `0x${BLOCK.toString(16)}`) throw Object.assign(new RpcError("header not found", -32000), { final: true });
        return answer(params[0].to, params[0].data);
      }
      throw new Error(`unexpected ${method}`);
    },
  };
}

const ADDRESSES = { engine: ENGINE, lens: LENS, vault: VAULT };

test("readSolvency reads every view at one block, pages through the orders and tolerates a feed with no price", async () => {
  const world = book();
  const rpc = mockRpc(world);
  const input = await readSolvency(rpc, ADDRESSES, { pageSize: 1 });
  assert.ok(rpc.blocks.length > 20);
  assert.deepEqual([...new Set(rpc.blocks)], [`0x${BLOCK.toString(16)}`], "every call pinned to the same block");
  assert.equal(rpc.calls.filter((c) => c === "getOrders").length, 2, "two orders, one per page");
  assert.equal(input.block, BLOCK);
  assert.equal(input.blockTime, TIME);
  assert.deepEqual(input.addresses, { engine: ENGINE, lens: LENS, vault: VAULT, usdc: USDC, oracle: ORACLE });
  assert.deepEqual(input.orders, world.orders);
  assert.deepEqual(input.feeds, world.feeds);
  assert.deepEqual(input.markets, world.markets);
  assert.deepEqual(input.vault, world.vault);
  assert.deepEqual(input.engine, world.engine);
  assert.deepEqual(computeSolvency(input), computeSolvency(world));
});

test("a node that has not seen the newest block yet: the read is made again, whole, three blocks back", async () => {
  const rpc = mockRpc(book(), { lagging: true });
  const input = await readSolvency(rpc, ADDRESSES);
  assert.equal(input.block, BLOCK - 3);
  assert.equal(input.blockTime, TIME - 3);
  const tags = rpc.blocks.slice(rpc.blocks.indexOf(`0x${(BLOCK - 3).toString(16)}`));
  assert.ok(tags.length > 20);
  assert.deepEqual([...new Set(tags)], [`0x${(BLOCK - 3).toString(16)}`], "every call of the second read at the same, earlier block");
  assert.ok(rpc.blocks.length - tags.length <= 4, "the failed read stopped at its first failure (four lanes at most)");
  const [r, expected] = [computeSolvency(input), computeSolvency(book())];
  assert.deepEqual([r.verdict, r.worstNoOffsets, r.worstNet, r.reserved.orderEscrow], [expected.verdict, expected.worstNoOffsets, expected.worstNet, expected.reserved.orderEscrow]);
  // A block asked for by number is never replaced by another.
  await assert.rejects(readSolvency(mockRpc(book(), { lagging: true }), ADDRESSES, { block: BLOCK }), /header not found/);
});

const tmp = () => mkdtempSync(join(tmpdir(), "dp-solvency-"));

test("runSolvency writes status/solvency.json: the report as decimal strings, where it was read, the sources, the keeper's tick", async () => {
  const file = join(tmp(), "solvency.json");
  const now = TIME * 1000 + 5_000;
  const health = { ok: true, last: { at: now - 42_000 } };
  await runSolvency({ ...ADDRESSES, chainId: 31337, file, maxSeconds: 5, rpc: mockRpc(book()), keeperHealth: health, now }, () => {});
  const doc = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(doc.schema, 1);
  assert.equal(doc.chainId, 31337);
  assert.equal(doc.engine, ENGINE);
  assert.equal(doc.oracle, ORACLE);
  assert.equal(doc.block, BLOCK);
  assert.equal(doc.updatedAt, new Date(now).toISOString());
  assert.equal(doc.verdict, "covered");
  assert.equal(doc.assets, "100000000000");
  assert.equal(doc.worstNoOffsets, "15500000000");
  assert.equal(doc.worstNet, "13850000000");
  assert.equal(doc.coverageBps, "64516");
  assert.equal(doc.markets[1].symbol, "ETH-USD");
  assert.equal(doc.markets[1].worstPrice, String(px(24_000)));
  assert.equal(doc.markets[2].worstSide, null);
  assert.equal(doc.reserved.openOrders, 1);
  assert.equal(doc.liveness.feeds[2].publishTime, null);
  assert.deepEqual(doc.keeper, { ok: true, lastTickAt: now - 42_000, ageSeconds: 42 });
  assert.deepEqual(doc.sources, SOURCES);
  assert.ok(!existsSync(`${file}.tmp`), "written through a temporary file and renamed");
});

test("settings: addresses from the deployment file (the environment wins), Arc's public RPCs as fallbacks, the keeper's health", () => {
  const dir = tmp();
  const deployment = join(dir, "arc-testnet.json");
  writeFileSync(deployment, JSON.stringify({ chainId: 5042002, rpcUrl: "https://rpc.example", engine: ENGINE.toUpperCase().replace("0X", "0x"), lens: LENS, vault: VAULT }));
  writeFileSync(join(dir, "keeper.json"), JSON.stringify({ ok: true, last: { at: 1 } }));
  const s = settings({ DEPLOYMENT: deployment, SOLVENCY_FILE: join(dir, "out.json"), KEEPER_HEALTH: join(dir, "keeper.json"), BLOCK: "77", HOUSE_VAULT_ADDRESS: ORACLE });
  assert.deepEqual([s.engine, s.lens, s.vault], [ENGINE, LENS, ORACLE]);
  assert.equal(s.chainId, 5042002);
  assert.equal(s.urls[0], "https://rpc.example");
  assert.ok(s.urls.includes("https://rpc.testnet.arc.io"));
  assert.equal(s.file, join(dir, "out.json"));
  assert.equal(s.block, 77);
  assert.equal(s.maxSeconds, 60);
  assert.deepEqual(s.keeperHealth, { ok: true, last: { at: 1 } });
  assert.equal(settings({ DEPLOYMENT: deployment, KEEPER_HEALTH: join(dir, "missing.json") }).keeperHealth, null, "no heartbeat, still a snapshot");
  assert.throws(() => settings({ PERP_ENGINE_ADDRESS: ENGINE, ENGINE_LENS_ADDRESS: LENS, RPC_URL: "http://127.0.0.1:1" }), /missing vault address/);
});

test("a failed read, a wrong chain or a run past MAX_SECONDS leaves the previous snapshot in place", async () => {
  const file = join(tmp(), "solvency.json");
  writeFileSync(file, '{"previous":true}\n');
  const keep = () => assert.equal(readFileSync(file, "utf8"), '{"previous":true}\n');
  const opts = { ...ADDRESSES, chainId: 31337, file, maxSeconds: 5 };

  await assert.rejects(runSolvency({ ...opts, rpc: mockRpc(book(), { fail: "reservedLiquidity" }) }, () => {}), /execution reverted/);
  keep();
  await assert.rejects(runSolvency({ ...opts, rpc: mockRpc(book(), { chainId: 1 }) }, () => {}), /RPC is chain 1, expected 31337/);
  keep();
  const started = Date.now();
  await assert.rejects(runSolvency({ ...opts, maxSeconds: 0.3, rpc: mockRpc(book(), { hang: true }) }, () => {}), /no complete read within 0.3 s/);
  assert.ok(Date.now() - started < 2_000, "bounded by MAX_SECONDS");
  keep();
});
