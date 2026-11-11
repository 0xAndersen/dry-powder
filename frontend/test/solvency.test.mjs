// The /solvency page's arithmetic (src/lib/solvency.ts): the book worked out by hand in keeper/test/solvency.test.mjs,
// price sweeps that show the "at one price" worst case is the greatest the vault can owe at any price, and parity with
// the keeper's snapshot module (keeper/src/solvency.mjs), whose file the page also reads.
// Run from frontend/ with: node --test test/solvency.test.mjs   (Node 22.18+ strips the TypeScript types on import)
import assert from "node:assert/strict";
import test from "node:test";
import { bound, computeSolvency, fmtBpsShare, fmtCoverage, marketSolvency, orderEscrow, parseSnapshot, positionWorstCase } from "../src/lib/solvency.ts";

// The keeper's module needs keeper/node_modules (CI installs the keeper first); without it the parity checks skip.
let keeper = null;
try {
  keeper = await import("../../keeper/src/solvency.mjs");
} catch {
  keeper = null;
}
const noKeeper = keeper ? false : "keeper/node_modules is not installed";

const usd = (n) => BigInt(Math.round(n * 1e6));
const px = (n) => BigInt(n) * 10n ** 18n;
const UNIT = 10n ** 36n;
const units = (size, entry) => (size * UNIT) / entry;
const TIME = 1_794_000_000;
const BTC = "0xe62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43";
const ETH = "0xff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace";
const SOL = "0xef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d";

const market = (symbol, id, mid, book = {}) => ({
  id,
  symbol,
  feedId: id,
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

/** A side of a market made of positions [{ size, margin, entry }], aggregated the way the engine keeps it. */
const side = (positions, prefix) => ({
  [`${prefix}Oi`]: positions.reduce((s, p) => s + p.size, 0n),
  [`${prefix}Units`]: positions.reduce((s, p) => s + units(p.size, p.entry), 0n),
  [`${prefix}Margin`]: positions.reduce((s, p) => s + p.margin, 0n),
});

// The book of keeper/test/solvency.test.mjs.
const btc = market("BTC-USD", BTC, px(101_000), {
  ...side([{ size: usd(10_000), margin: usd(100), entry: px(100_000) }], "long"),
  ...side([{ size: usd(4_000), margin: usd(400), entry: px(100_000) }], "short"),
});
const eth = market("ETH-USD", ETH, px(4_000), {
  ...side([{ size: usd(2_000), margin: usd(1_000), entry: px(4_000) }], "long"),
  ...side([{ size: usd(50_000), margin: usd(50), entry: px(4_000) }], "short"),
});
const sol = market("SOL-USD", SOL, px(180));
const book = (over = {}) => ({
  block: 1_234,
  blockTime: TIME,
  addresses: { engine: "0xe1", lens: "0xe2", vault: "0xe3", usdc: "0xe4", oracle: "0xe5" },
  vault: {
    totalHouseBalance: usd(100_000),
    totalAssets: usd(99_940),
    markedValue: usd(99_940),
    entryValue: usd(100_000),
    pendingStakerYield: usd(2),
    freeLiquidity: usd(98_440),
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
    balance: usd(1_601.375),
  },
  markets: [btc, eth, sol],
  orders: [
    { orderType: 0, margin: usd(50), feeBudget: usd(0.075), executionFee: usd(0.1), takeProfit: px(110_000), stopLoss: 0n },
    { orderType: 1, margin: 0n, feeBudget: 0n, executionFee: usd(0.1), takeProfit: 0n, stopLoss: 0n },
  ],
  feeds: [
    { id: BTC, publishTime: TIME - 2 },
    { id: ETH, publishTime: TIME - 30 },
    { id: SOL, publishTime: null },
  ],
  ...over,
});

test("the hand-worked book: both worst cases, coverage, the book at current prices, exposure and reserves", () => {
  const r = computeSolvency(book());
  assert.equal(r.verdict, "covered");
  assert.equal(r.worstNoOffsets, usd(15_500), "10x of 100 + 400 + 1,000 + 50 of margin");
  assert.equal(r.worstNet, usd(13_850), "BTC falling to zero (4,000 - 100) plus ETH at 24,000 (10,000 - 50)");
  assert.equal(r.coverageBps, 64_516n);
  assert.equal(r.netCoverageBps, 72_202n);
  assert.deepEqual(
    r.markets.map((m) => [m.symbol, m.worstSide, m.worstPrice]),
    [
      ["BTC-USD", "short", 0n],
      ["ETH-USD", "long", px(24_000)],
      ["SOL-USD", null, null],
    ],
  );
  assert.equal(r.current.traderPnl, usd(60));
  assert.equal(r.current.traderPnl, r.current.engineTraderPnl);
  assert.equal(r.exposure.exposureSum, r.exposure.totalExposure);
  assert.equal(r.exposure.reservedComputed, r.exposure.reservedLiquidity);
  assert.equal(r.reserved.orderEscrow, usd(50.375));
  assert.equal(r.reserved.engineBooks, r.reserved.engineBalance);
  assert.deepEqual(
    r.liveness.feeds.map((f) => f.age),
    [2, 30, null],
  );
  assert.equal(computeSolvency(book({ vault: { ...book().vault, totalHouseBalance: usd(14_000) } })).verdict, "covered-net");
  assert.equal(computeSolvency(book({ vault: { ...book().vault, totalHouseBalance: usd(10_000) } })).verdict, "short");
  assert.equal(computeSolvency(book({ markets: [sol] })).verdict, "idle");
  assert.equal(orderEscrow({ orderType: 4, margin: usd(10), feeBudget: 0n, executionFee: usd(0.1), takeProfit: 1n, stopLoss: 1n }), usd(10.3));
});

// ─────────────────────────────── Price sweeps ───────────────────────────────

/** A small deterministic generator, so a failure can be replayed. */
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** Positions at leverages from 1x to 5000x and entries within 20% of `base`. */
function randomPositions(next, base, count) {
  const levs = [1, 2, 3, 5, 10, 20, 50, 100, 500, 1000, 5000];
  return Array.from({ length: count }, () => {
    const margin = usd(5 + Math.floor(next() * 500));
    const lev = BigInt(levs[Math.floor(next() * levs.length)]);
    const entry = (base * BigInt(800 + Math.floor(next() * 400))) / 1000n;
    return { margin, size: margin * lev, entry };
  });
}

/** The engine's mark of a whole market at `price`: each side from its units, bounded (PerpEngineExt). */
const markAt = (m, price) => bound((m.longUnits * price) / UNIT - m.longOi, m.longMargin, 10n) + bound(m.shortOi - (m.shortUnits * price) / UNIT, m.shortMargin, 10n);

/** One position's result at `price`: price PnL rounded as PositionMath does, between its margin and its cap. */
function positionAt(p, price, isLong) {
  const profit = isLong ? price >= p.entry : price <= p.entry;
  const diff = price > p.entry ? price - p.entry : p.entry - price;
  const n = p.size * diff;
  const raw = profit ? n / p.entry : -((n + p.entry - 1n) / p.entry);
  return bound(raw, p.margin, 10n);
}

/** Prices from zero to four times `base`, plus the market's own worst-case price and its neighbours. */
function sweep(base, m) {
  const out = [0n];
  for (let i = 1n; i <= 800n; i += 1n) out.push((base * i) / 200n);
  if (m.worstPrice !== null) for (const d of [-2n, -1n, 0n, 1n, 2n]) if (m.worstPrice + d >= 0n) out.push(m.worstPrice + d);
  return out;
}

test("at one price: no price makes the marked book owe more than the worst case, and its own price comes within rounding of it", () => {
  const next = rng(20261111);
  for (let round = 0; round < 60; round += 1) {
    const base = px(100 + Math.floor(next() * 100_000));
    const longs = randomPositions(next, base, Math.floor(next() * 5));
    const shorts = randomPositions(next, base, Math.floor(next() * 5));
    if (longs.length + shorts.length === 0) continue;
    const input = market("X", BTC, base, { ...side(longs, "long"), ...side(shorts, "short") });
    const m = marketSolvency(input, 10n);
    let top = null;
    for (const price of sweep(base, m)) {
      const owed = markAt(input, price);
      assert.ok(owed <= m.worstNet + 1n, `round ${round}: at ${price} the book owes ${owed}, above the worst case ${m.worstNet}`);
      if (top === null || owed > top) top = owed;
    }
    if (m.worstPrice !== null) {
      const at = markAt(input, m.worstPrice);
      assert.ok(m.worstNet - at <= 10n, `round ${round}: at its own price the book owes ${at}, worst case ${m.worstNet}`);
    }
    assert.ok(m.worstNet - top <= 10n, `round ${round}: the sweep's highest is ${top}, the worst case ${m.worstNet}`);
    assert.ok(m.worstNet <= m.worstNoOffsets);
    assert.ok(markAt(input, base) <= m.worstNet + 1n, "the book now is never above the worst case");
  }
});

test("with one position a side the market's worst case is exactly what the two positions can cost the vault at one price", () => {
  const next = rng(42);
  for (let round = 0; round < 60; round += 1) {
    const base = px(1_000 + Math.floor(next() * 50_000));
    const [long] = randomPositions(next, base, 1);
    const [short] = randomPositions(next, base, 1);
    const input = market("X", BTC, base, { ...side([long], "long"), ...side([short], "short") });
    const m = marketSolvency(input, 10n);
    let top = null;
    for (const price of sweep(base, m)) {
      const owed = positionAt(long, price, true) + positionAt(short, price, false);
      if (top === null || owed > top) top = owed;
      // Per position and per side the rounding differs by at most a unit or two.
      assert.ok(owed <= m.worstNet + 2n, `round ${round}: the positions owe ${owed} at ${price}, above ${m.worstNet}`);
    }
    assert.ok(m.worstNet - top <= 10n, `round ${round}: highest ${top}, worst case ${m.worstNet}`);
  }
});

test("no offsets is a hard bound: whatever each position's price, none wins more than its cap", () => {
  const next = rng(7);
  for (let round = 0; round < 40; round += 1) {
    const base = px(50 + Math.floor(next() * 5_000));
    const longs = randomPositions(next, base, 1 + Math.floor(next() * 4));
    const shorts = randomPositions(next, base, 1 + Math.floor(next() * 4));
    const m = marketSolvency(market("X", BTC, base, { ...side(longs, "long"), ...side(shorts, "short") }), 10n);
    // Even with each position at its own most favourable price (as if the two sides could both win everywhere).
    const best = [...longs.map((p) => [p, true]), ...shorts.map((p) => [p, false])].reduce((s, [p, isLong]) => {
      const top = [0n, base / 2n, base * 2n, base * 100n].map((price) => positionAt(p, price, isLong)).reduce((a, b) => (b > a ? b : a));
      return s + top;
    }, 0n);
    assert.ok(best <= m.worstNoOffsets, `round ${round}: ${best} > ${m.worstNoOffsets}`);
  }
});

// ─────────────────────────────── One position, display ───────────────────────────────

test("one position's worst case: its cap, and the price that reaches it", () => {
  const long = { priceId: BTC, isLong: true, margin: usd(100), size: usd(10_000), entryPrice: px(100_000) };
  assert.deepEqual(positionWorstCase(long, 10n), { cap: usd(1_000), capPrice: px(110_000) });
  const short = { ...long, isLong: false, margin: usd(10), size: usd(10_000) };
  assert.deepEqual(positionWorstCase(short, 10n), { cap: usd(100), capPrice: px(99_000) });
  assert.deepEqual(positionWorstCase({ ...short, margin: usd(1_000) }, 10n), { cap: usd(10_000), capPrice: null }, "a 10x short reaches its cap only at zero");
});

test("ratios are truncated, never rounded up past the line", () => {
  assert.equal(fmtCoverage(9_999n), "0.99x");
  assert.equal(fmtCoverage(10_000n), "1.00x");
  assert.equal(fmtCoverage(64_516n), "6.45x");
  assert.equal(fmtCoverage(138_812n), "13.8x");
  assert.equal(fmtCoverage(12_345_678n), "1,234x");
  assert.equal(fmtCoverage(null), "—");
  assert.equal(fmtBpsShare(250n), "2.5%");
  assert.equal(fmtBpsShare(9_999n), "99.9%");
});

// ─────────────────────────────── The keeper ───────────────────────────────

test("the keeper's module computes the same report from the same input", { skip: noKeeper }, () => {
  assert.deepEqual(keeper.computeSolvency(book()), computeSolvency(book()));
  const next = rng(99);
  for (let round = 0; round < 40; round += 1) {
    const markets = Array.from({ length: 1 + Math.floor(next() * 4) }, (_, i) => {
      const base = px(10 + Math.floor(next() * 90_000));
      const settled = next() < 0.1;
      return market(`M${i}`, `0x${String(i).padStart(64, "0")}`, next() < 0.15 ? 0n : base, {
        ...side(randomPositions(next, base, Math.floor(next() * 4)), "long"),
        ...side(randomPositions(next, base, Math.floor(next() * 4)), "short"),
        settlementPrice: settled ? base : 0n,
      });
    });
    const orders = Array.from({ length: Math.floor(next() * 4) }, () => ({
      orderType: Math.floor(next() * 5),
      margin: usd(Math.floor(next() * 100)),
      feeBudget: usd(Math.floor(next() * 3)),
      executionFee: usd(0.1),
      takeProfit: next() < 0.5 ? 1n : 0n,
      stopLoss: next() < 0.5 ? 1n : 0n,
    }));
    const input = book({ markets, orders, vault: { ...book().vault, totalHouseBalance: usd(Math.floor(next() * 50_000)) } });
    assert.deepEqual(keeper.computeSolvency(input), computeSolvency(input), `round ${round}`);
  }
});

test("the page reads the snapshot the keeper writes, and refuses one for another deployment", { skip: noKeeper }, () => {
  const report = keeper.computeSolvency(book());
  const doc = JSON.parse(JSON.stringify(keeper.serializeSolvency(report, { chainId: 5042002, addresses: book().addresses, updatedAt: "2026-11-11T08:00:00.000Z" })));
  const read = parseSnapshot(doc, { chainId: 5042002, engine: "0xE1" });
  assert.equal(read.status, "ready");
  assert.deepEqual(read.snapshot, {
    block: 1_234,
    blockTime: TIME,
    updatedAt: "2026-11-11T08:00:00.000Z",
    verdict: "covered",
    assets: report.assets,
    worstNoOffsets: report.worstNoOffsets,
    worstNet: report.worstNet,
    coverageBps: report.coverageBps,
    netCoverageBps: report.netCoverageBps,
  });
  assert.equal(parseSnapshot(doc, { chainId: 5042002, engine: "0x00000000000000000000000000000000000000e9" }).status, "mismatch");
  assert.equal(parseSnapshot({ ...doc, schema: 2 }, { chainId: 5042002, engine: "0xe1" }).status, "error");
  assert.equal(parseSnapshot({ ...doc, assets: "lots" }, { chainId: 5042002, engine: "0xe1" }).status, "error");
});
