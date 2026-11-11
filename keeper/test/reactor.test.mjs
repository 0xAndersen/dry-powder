// The operator end to end, off-chain: a real Kraken venue over a mock WebSocket feeds the median, and a fake chain
// records every transaction the operator sends (decoded, with the prices it carries).
import assert from "node:assert/strict";
import { test } from "node:test";
import { privateKeyToAccount } from "viem/accounts";
import { makeOperator } from "../src/operator.mjs";
import { makeSender } from "../src/sender.mjs";
import { makeKraken, makeMedianSource } from "../src/sources.mjs";
import { ADDR, fakeChain, marketView, orderOf, positionView } from "./helpers/fake-chain.mjs";
import { krakenWs } from "./helpers/kraken-ws.mjs";
import { waitFor } from "./helpers/ws-server.mjs";

// Anvil's development account #2 (local chains only).
const account = privateKeyToAccount("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a");
const wallet = { account };
const trader = "0x00000000000000000000000000000000000000aa";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pct = (xs, p) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.ceil(p * xs.length) - 1)];

async function setup({ markets, positions = [], orders = [], prices, opts = {}, funder = null, warn = () => {}, balances = {} }) {
  const ws = await krakenWs();
  const chain = fakeChain({ markets, positions, orders, prices });
  for (const [a, wei] of Object.entries(balances)) chain.st.balances.set(a.toLowerCase(), wei);
  const venue = makeKraken({ restUrl: "http://127.0.0.1:9", wsUrl: ws.url });
  const op = makeOperator({
    pub: chain.pub,
    publisher: wallet,
    keeper: wallet,
    funder,
    chainId: 31337,
    addresses: ADDR,
    kraken: makeMedianSource([venue]),
    opts: { minFeeGwei: 2, receiptPollMs: 5, urgentPollMs: 2, bookRefreshMs: 600_000, slowTickMs: 3_600_000, settleEpochs: false, heartbeatSeconds: 60, moveBps: 5, turboMoveBps: 1, ...opts },
    log: () => {},
    warn,
  });
  await op.start();
  await waitFor(() => ws.subscribed(), 3_000, "subscription");
  return { ws, st: chain.st, op, close: async () => (await op.stop(1_000), await ws.close()) };
}
const nextSend = (st, fn, timeoutMs = 3_000) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no ${fn} within ${timeoutMs} ms (sent: ${st.sent.map((s) => s.functionName).join(", ") || "nothing"})`)), timeoutMs);
    st.onSend = (rec) => {
      if (rec.functionName !== fn) return;
      clearTimeout(timer);
      resolve(rec);
    };
  });

test("a price through a liquidation price liquidates at once, the price in the same transaction", async () => {
  const turbo = marketView({ symbol: "BTC-USD-TURBO", key: "BTC", turbo: true, price: 100_000 });
  const pos = positionView({ market: turbo, trader, entry: 100_000, margin: 100, size: 100_000, lp: 99_910 });
  const { ws, st, op, close } = await setup({ markets: [turbo], positions: [pos], prices: { BTC: { price: 100_000 } } });
  try {
    ws.push("BTC", 100_000, 100_002);
    await sleep(150);
    assert.equal(st.sent.filter((s) => s.functionName === "liquidateBatch").length, 0, "nothing at 100,001");
    const sent = nextSend(st, "liquidateBatch");
    const t0 = ws.push("BTC", 99_899, 99_901);
    const rec = await sent;
    assert.deepEqual(rec.args[0], [pos.key]);
    assert.deepEqual(rec.updates.map((u) => [u.key, u.price]), [["BTC", 99_900]], "the crossing price rides along");
    assert.equal(rec.gas, 800_000n, "broadcast at once at the fixed limit, no simulation round trip");
    assert.equal(rec.maxPriorityFeePerGas, 10n ** 9n, "liquidations keep the full tip");
    assert.ok(rec.at - t0 < 250, `reacted in ${rec.at - t0} ms`);
    await waitFor(() => op.health().latency.liquidation.n === 1, 2_000, "latency sample");
    const h = op.health();
    assert.equal(h.slow, false);
    assert.equal(op.stats.liquidated, 1);
    assert.equal(h.feeds.BTC.sources.kraken.via, "ws");
    assert.ok(h.feeds.BTC.sources.kraken.ageMs < 1_000);
  } finally {
    await close();
  }
});

test("reaction time: crossings a second or more apart are each acted on at once", async () => {
  const turbo = marketView({ symbol: "BTC-USD-TURBO", key: "BTC", turbo: true, price: 100_000 });
  const traders = Array.from({ length: 10 }, (_, i) => `0x${(0xb0 + i).toString(16).padStart(40, "0")}`);
  const positions = traders.map((t, i) => positionView({ market: turbo, trader: t, entry: 100_000, margin: 100, size: 100_000, lp: 99_990 - 5 * i }));
  const { ws, st, op, close } = await setup({ markets: [turbo], positions, prices: { BTC: { price: 100_000, publishTime: Math.floor(Date.now() / 1000) - 5 } } });
  try {
    ws.push("BTC", 100_000, 100_000);
    await sleep(100);
    const reaction = [];
    for (let i = 0; i < positions.length; i += 1) {
      const sent = nextSend(st, "liquidateBatch");
      const mid = 99_990 - 5 * i - 1;
      const t0 = ws.push("BTC", mid, mid);
      const rec = await sent;
      assert.deepEqual(rec.args[0], [positions[i].key], `only the position just crossed (${i})`);
      reaction.push(rec.at - t0);
      await sleep(1_000 + Math.random() * 100);
    }
    await waitFor(() => op.health().latency.liquidation.n === 10, 3_000, "10 samples");
    const l = op.health().latency.liquidation;
    console.log(`# quote -> liquidateBatch broadcast: p50 ${pct(reaction, 0.5)} ms, p95 ${pct(reaction, 0.95)} ms, max ${Math.max(...reaction)} ms; crossing -> receipt (keeper's own measure): p50 ${l.p50Ms} ms, p95 ${l.p95Ms} ms`);
    assert.ok(pct(reaction, 0.95) < 100, `p95 ${pct(reaction, 0.95)} ms`);
    assert.ok(l.p95Ms < 200);
    assert.equal(new Set(st.sent.map((s) => s.nonce)).size, st.sent.length, "no nonce used twice");
    const stamps = st.sent.filter((s) => s.functionName === "liquidateBatch").map((s) => s.updates[0].publishTime);
    assert.ok(stamps.every((p, i) => i === 0 || p > stamps[i - 1]), "each carried a strictly newer price");
  } finally {
    await close();
  }
});

test("a burst on one feed: the oracle takes one new price a second, so later crossings go at the turn of the second", async () => {
  const turbo = marketView({ symbol: "BTC-USD-TURBO", key: "BTC", turbo: true, price: 100_000 });
  const traders = Array.from({ length: 4 }, (_, i) => `0x${(0xc0 + i).toString(16).padStart(40, "0")}`);
  const positions = traders.map((t, i) => positionView({ market: turbo, trader: t, entry: 100_000, margin: 100, size: 100_000, lp: 99_990 - 5 * i }));
  const { ws, st, op, close } = await setup({ markets: [turbo], positions, prices: { BTC: { price: 100_000, publishTime: Math.floor(Date.now() / 1000) - 5 } } });
  try {
    ws.push("BTC", 100_000, 100_000);
    await sleep(100);
    // Four crossings 30 ms apart, each through one more liquidation price.
    const pushedAt = [];
    for (let i = 0; i < 4; i += 1) {
      pushedAt.push(ws.push("BTC", 99_990 - 5 * i - 1, 99_990 - 5 * i - 1));
      await sleep(30);
    }
    await waitFor(() => op.stats.liquidated === 4, 4_000, "all four liquidated");
    const liqs = st.sent.filter((s) => s.functionName === "liquidateBatch");
    const stamps = liqs.map((s) => s.updates[0].publishTime);
    assert.ok(stamps.every((p, i) => i === 0 || p > stamps[i - 1]), `strictly newer each time (${stamps.join(", ")})`);
    assert.ok(liqs[0].at - pushedAt[0] < 100, "the first goes at once");
    const last = liqs.at(-1).at - pushedAt.at(-1);
    assert.ok(last < 2_100, `the last within two turns of the second (${last} ms)`);
    assert.ok((op.stats.waitedForSecond ?? 0) >= 1);
  } finally {
    await close();
  }
});

test("within the second a feed already used: a market order fills at once on the price broadcast, a newer crossing waits for the turn", async () => {
  const turbo = marketView({ symbol: "BTC-USD-TURBO", key: "BTC", turbo: true, price: 100_000 });
  const a = positionView({ market: turbo, trader, entry: 100_000, margin: 100, size: 100_000, lp: 99_910 });
  const b = positionView({ market: turbo, trader: "0x00000000000000000000000000000000000000cc", entry: 100_000, margin: 100, size: 100_000, lp: 99_895 });
  // Start just after the turn of a second, with the oracle holding a price stamped this very second.
  while (Date.now() % 1_000 > 30) await sleep(5);
  const { ws, st, op, close } = await setup({ markets: [turbo], positions: [a, b], prices: { BTC: { price: 100_000, publishTime: Math.floor(Date.now() / 1000) } } });
  try {
    const first = nextSend(st, "liquidateBatch");
    ws.push("BTC", 99_900, 99_900); // through A only; stamped a second ahead (the oracle holds this second)
    const liqA = await first;
    assert.deepEqual(liqA.args[0], [a.key]);
    // The same second: B is crossed by a newer quote, and a market buy appears.
    st.orders.push(orderOf({ id: 11, market: turbo, trader: "0x00000000000000000000000000000000000000dd", orderType: 0, trigger: 100_500 }));
    st.block += 1n;
    st.logs.push({ address: ADDR.engine });
    const fill = nextSend(st, "executeOrder");
    ws.push("BTC", 99_890, 99_890);
    await op.tick();
    const rec = await fill;
    assert.equal(rec.args[1][0], liqA.args[1][0], "the market order carries the very update the liquidation did");
    assert.equal(st.sent.filter((s) => s.functionName === "liquidateBatch").length, 1, "B waits: at 99,900 it is not liquidatable");
    const second = await nextSend(st, "liquidateBatch", 2_000);
    assert.deepEqual(second.args[0], [b.key]);
    assert.ok(second.updates[0].publishTime > liqA.updates[0].publishTime);
    assert.equal(second.updates[0].price, 99_890);
  } finally {
    await close();
  }
});

test("quotes in quick succession never send the same order twice", async () => {
  const btc = marketView({ symbol: "BTC-USD", key: "BTC", price: 100_000 });
  const orders = Array.from({ length: 8 }, (_, i) => orderOf({ id: 20 + i, market: btc, trader: `0x${(0xd0 + i).toString(16).padStart(40, "0")}`, orderType: 0, trigger: 100_500 }));
  const { ws, st, close } = await setup({ markets: [btc], orders, prices: { BTC: { price: 100_000, publishTime: Math.floor(Date.now() / 1000) - 5 } } });
  try {
    for (let i = 0; i < 5; i += 1) ws.push("BTC", 100_000 + i, 100_002 + i);
    await waitFor(() => st.sent.filter((s) => s.functionName === "executeOrder").length >= 8, 3_000, "eight fills");
    await sleep(300);
    const ids = st.sent.filter((s) => s.functionName === "executeOrder").map((s) => Number(s.args[0]));
    assert.deepEqual(ids.sort((a, b) => a - b), [20, 21, 22, 23, 24, 25, 26, 27], "each order once");
  } finally {
    await close();
  }
});

test("a take-profit fills the moment the price reaches it, and not before", async () => {
  const btc = marketView({ symbol: "BTC-USD", key: "BTC", price: 100_000 });
  const pos = positionView({ market: btc, trader, entry: 100_000, margin: 1_000, size: 10_000, lp: 91_000 });
  const tp = orderOf({ id: 7, market: btc, trader, orderType: 1, trigger: 100_050 });
  const { ws, st, close } = await setup({ markets: [btc], positions: [pos], orders: [tp], prices: { BTC: { price: 100_000 } } });
  try {
    ws.push("BTC", 100_039, 100_041);
    await sleep(150);
    assert.equal(st.sent.filter((s) => s.functionName === "executeOrder").length, 0, "mid 100,040 is short of 100,050");
    const sent = nextSend(st, "executeOrder");
    ws.push("BTC", 100_059, 100_061);
    const rec = await sent;
    assert.equal(rec.args[0], 7n);
    assert.deepEqual(rec.updates.map((u) => [u.key, u.price]), [["BTC", 100_060]]);
    assert.equal(rec.gas, 2_000_000n);
  } finally {
    await close();
  }
});

test("v3.3: exits wait out their position's minimum hold and go the second it ends; a liquidation never waits", async () => {
  const turbo = marketView({ symbol: "BTC-USD-TURBO", key: "BTC", turbo: true, maxLeverage: 5000, price: 100_000 });
  // Start just after the turn of a second: the hold ends two turns from now.
  while (Date.now() % 1_000 > 30) await sleep(5);
  const now = Math.floor(Date.now() / 1000);
  const other = "0x00000000000000000000000000000000000000ab";
  // Both opened a second ago and held 3 s: a 2000x long with a market close waiting, and a 5000x long.
  const held = positionView({ market: turbo, trader, entry: 100_000, margin: 10, size: 20_000, lp: 99_955, openedAt: now - 1, minHold: 3 });
  const thin = positionView({ market: turbo, trader: other, entry: 100_000, margin: 10, size: 50_000, lp: 99_984, openedAt: now - 1, minHold: 3 });
  const exit = orderOf({ id: 5, market: turbo, trader, orderType: 3, trigger: 0, createdAt: now - 1 });
  const { ws, st, close } = await setup({ markets: [turbo], positions: [held, thin], orders: [exit], prices: { BTC: { price: 100_000, publishTime: now - 1 } } });
  try {
    ws.push("BTC", 100_000, 100_000);
    await sleep(150);
    assert.equal(st.sent.filter((s) => s.functionName === "executeOrder").length, 0, "the close is held");
    // Through the 5000x position's liquidation price inside its hold: liquidated at once.
    const liq = nextSend(st, "liquidateBatch");
    ws.push("BTC", 99_980, 99_980);
    assert.deepEqual((await liq).args[0], [thin.key]);
    const fill = nextSend(st, "executeOrder", 4_000);
    const rec = await fill;
    const holdEnd = (now + 2) * 1000;
    assert.equal(rec.args[0], 5n);
    assert.ok(rec.at >= holdEnd, `sent ${holdEnd - rec.at} ms before the hold ended`);
    assert.ok(rec.at - holdEnd < 500, `sent ${rec.at - holdEnd} ms after the hold ended, with no quote to prompt it`);
    assert.equal(rec.updates[0].price, 99_980, "with the latest price");
  } finally {
    await close();
  }
});

test("the fast loop catches what no quote announces: an order placed already through the market", async () => {
  const btc = marketView({ symbol: "BTC-USD", key: "BTC", price: 100_000 });
  const { ws, st, op, close } = await setup({ markets: [btc], prices: { BTC: { price: 100_000 } } });
  try {
    ws.push("BTC", 100_000, 100_002);
    await sleep(100);
    // A market buy (limit above the ask) lands on-chain; the engine's event is all the keeper hears of it.
    st.orders.push(orderOf({ id: 9, market: btc, trader, orderType: 0, trigger: 100_500 }));
    st.block += 1n;
    st.logs.push({ address: ADDR.engine });
    const sent = nextSend(st, "executeOrder");
    await op.tick();
    const rec = await sent;
    assert.equal(rec.args[0], 9n);
    assert.equal(rec.updates[0].price, 100_001);
  } finally {
    await close();
  }
});

// A position far from its liquidation price: what makes a market one that readers watch.
const holding = (market, entry, who = "0x00000000000000000000000000000000000000ee") => positionView({ market, trader: who, entry, margin: 1_000, size: 2_000, lp: entry / 2 });

test("publish thresholds are per market: 1 bp moves a Turbo feed, a Standard one waits for 5 bp", async () => {
  const turbo = marketView({ symbol: "BTC-USD-TURBO", key: "BTC", turbo: true, price: 100_000 });
  const eth = marketView({ symbol: "ETH-USD", key: "ETH", price: 4_000 });
  const { ws, st, close } = await setup({ markets: [turbo, eth], positions: [holding(turbo, 100_000), holding(eth, 4_000)], prices: { BTC: { price: 100_000 }, ETH: { price: 4_000 } } });
  const pushes = () => st.sent.filter((s) => s.functionName === "updatePriceFeeds").map((s) => s.updates.map((u) => u.key).join("+"));
  try {
    ws.push("BTC", 100_000.5, 100_000.5); // 0.05 bp
    ws.push("ETH", 4_000.1, 4_000.1); // 0.25 bp
    await sleep(200);
    assert.deepEqual(pushes(), [], "nothing moved enough");
    ws.push("BTC", 100_020, 100_020); // +2 bp
    ws.push("ETH", 4_000.8, 4_000.8); // +2 bp
    await waitFor(() => pushes().length === 1, 2_000, "a push");
    await sleep(200);
    assert.deepEqual(pushes(), ["BTC"], "BTC (Turbo, 1 bp) only");
    ws.push("ETH", 4_002.4, 4_002.4); // +6 bp from the last push
    await waitFor(() => pushes().length === 2, 2_000, "a second push");
    assert.deepEqual(pushes(), ["BTC", "ETH"]);
  } finally {
    await close();
  }
});

test("an idle venue (no positions, no orders) pushes each feed at most once per IDLE_HEARTBEAT_SECONDS, whatever the price does", async () => {
  const btc = marketView({ symbol: "BTC-USD", key: "BTC", price: 100_000 });
  const eth = marketView({ symbol: "ETH-USD", key: "ETH", price: 4_000 });
  const old = Math.floor(Date.now() / 1000) - 30;
  const { ws, st, op, close } = await setup({ markets: [btc, eth], prices: { BTC: { price: 100_000, publishTime: old }, ETH: { price: 4_000, publishTime: old } }, opts: { heartbeatSeconds: 1, idleHeartbeatSeconds: 2, moveBps: 10, turboMoveBps: undefined } });
  try {
    const started = Date.now();
    for (let i = 0; Date.now() - started < 5_500; i += 1) {
      // 50 bp swings every 250 ms, far past any move threshold, and the fast loop running.
      const k = i % 2 ? 1.005 : 0.995;
      ws.push("BTC", 100_000 * k, 100_000 * k);
      ws.push("ETH", 4_000 * k, 4_000 * k);
      await op.tick();
      await sleep(250);
    }
    const pushes = st.sent.filter((s) => s.functionName === "updatePriceFeeds");
    for (const key of ["BTC", "ETH"]) {
      const times = pushes.flatMap((p) => p.updates.filter((u) => u.key === key).map((u) => u.publishTime));
      assert.ok(times.length >= 2 && times.length <= 3, `${key} pushed ${times.length} times in 5.5 s (${times.join(", ")})`);
      for (let j = 1; j < times.length; j += 1) assert.ok(times[j] - times[j - 1] >= 2, `${key} pushed again too soon (${times.join(", ")})`);
    }
    assert.ok(pushes.every((p) => p.maxPriorityFeePerGas === 0n), "reader pushes offer no tip");
  } finally {
    await close();
  }
});

test("a market with an open position is pushed on the heartbeat and on a MOVE_BPS move", async () => {
  const btc = marketView({ symbol: "BTC-USD", key: "BTC", price: 100_000 });
  const now = Math.floor(Date.now() / 1000);
  const { ws, st, op, close } = await setup({ markets: [btc], positions: [holding(btc, 100_000)], prices: { BTC: { price: 100_000, publishTime: now } }, opts: { heartbeatSeconds: 3, idleHeartbeatSeconds: 1_800, moveBps: 10, turboMoveBps: undefined } });
  const pushes = () => st.sent.filter((s) => s.functionName === "updatePriceFeeds");
  try {
    ws.push("BTC", 100_020, 100_020); // 2 bp: under the threshold
    await op.tick();
    await sleep(300);
    assert.equal(pushes().length, 0, "neither a move nor the heartbeat yet");
    await waitFor(async () => (await op.tick(), pushes().length === 1), 6_000, "the heartbeat push");
    assert.ok(pushes()[0].updates[0].publishTime - now >= 3, "60 s in production, 3 s here");
    // 11 bp from the price just pushed: pushed at once (or at the turn of the second the last push used).
    const sent = nextSend(st, "updatePriceFeeds");
    ws.push("BTC", 100_130, 100_130);
    assert.equal((await sent).updates[0].price, 100_130);
  } finally {
    await close();
  }
});

test("status: native balance per key, the hour's gas spend, the runway, and one warning line per condition", async () => {
  const eth = marketView({ symbol: "ETH-USD", key: "ETH", price: 4_000 });
  const warnings = [];
  const { ws, st, op, close } = await setup({
    markets: [eth],
    positions: [holding(eth, 4_000)],
    prices: { ETH: { price: 4_000, publishTime: Math.floor(Date.now() / 1000) - 61 } },
    opts: { slowTickMs: 100, balanceEveryMs: 100, runwayAfterMs: 0 },
    warn: (m) => warnings.push(m),
    balances: { [account.address]: 10n ** 14n }, // 0.0001 USDC
  });
  try {
    ws.push("ETH", 4_000, 4_000);
    await sleep(50);
    await op.tick(); // the heartbeat push
    await waitFor(() => st.sent.some((s) => s.functionName === "updatePriceFeeds"), 2_000, "push");
    await waitFor(async () => (await op.tick(), await sleep(120), op.health().gas?.roles.publisher.spend1hUsdc > 0), 3_000, "spend measured");
    const g = op.health().gas;
    assert.equal(g.roles.publisher.balanceUsdc, 0.0001);
    assert.equal(g.roles.keeper.address, account.address);
    assert.ok(g.total.spend1hUsdc > 0 && g.total.runwayDays < 2, JSON.stringify(g.total));
    assert.ok(g.pushNeedUsdc > 0.0001, "the max-fee budget of one push");
    for (let i = 0; i < 5; i += 1) {
      await op.tick();
      await sleep(120);
    }
    assert.equal(warnings.filter((w) => /under the .* one push needs/.test(w)).length, 1, warnings.join(" | "));
    assert.equal(warnings.filter((w) => /gas runway/.test(w)).length, 1);
    assert.equal(warnings.filter((w) => /one liquidation needs/.test(w)).length, 1);
  } finally {
    await close();
  }
});

test("top-ups: a funder short of a full top-up sends what it can spare, keeping a little for its own fee", async () => {
  // Anvil's development account #1 as the funder (local chains only).
  const funderAccount = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
  const eth = marketView({ symbol: "ETH-USD", key: "ETH", price: 4_000 });
  const { st, op, close } = await setup({
    markets: [eth],
    prices: { ETH: { price: 4_000 } },
    funder: { account: funderAccount },
    opts: { slowTickMs: 50, minGas: 1, topUp: 3 },
    balances: { [account.address]: 5n * 10n ** 17n, [funderAccount.address]: 2n * 10n ** 18n }, // 0.5 and 2 USDC
  });
  try {
    await waitFor(async () => (await op.tick(), await sleep(60), st.sent.some((s) => s.functionName === "transfer")), 3_000, "a partial top-up");
    const t = st.sent.find((s) => s.functionName === "transfer");
    assert.equal(t.to.toLowerCase(), account.address.toLowerCase());
    assert.equal(t.value, 2n * 10n ** 18n - 5n * 10n ** 16n, "2 USDC less the 0.05 reserve");
    assert.equal(op.stats.errors.topUp ?? 0, 0);
  } finally {
    await close();
  }
});

test("top-ups: a funder with too little to spare is counted and said once, then left alone for 30 minutes", async () => {
  const funderAccount = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
  const eth = marketView({ symbol: "ETH-USD", key: "ETH", price: 4_000 });
  const warnings = [];
  const { st, op, close } = await setup({
    markets: [eth],
    prices: { ETH: { price: 4_000 } },
    funder: { account: funderAccount },
    opts: { slowTickMs: 50, balanceEveryMs: 3_600_000, minGas: 1, topUp: 3 },
    warn: (m) => warnings.push(m),
    balances: { [account.address]: 5n * 10n ** 17n, [funderAccount.address]: 2n * 10n ** 17n }, // 0.5 and 0.2 USDC
  });
  const transfers = () => st.sent.filter((s) => s.functionName === "transfer");
  try {
    for (let i = 0; i < 6; i += 1) {
      await op.tick();
      await sleep(80);
    }
    assert.equal(transfers().length, 0);
    assert.equal(op.stats.errors.topUp, 1, "counted once");
    assert.equal(warnings.filter((w) => /too little to top up/.test(w)).length, 1);
    st.balances.set(funderAccount.address.toLowerCase(), 10n ** 21n);
    for (let i = 0; i < 4; i += 1) {
      await op.tick();
      await sleep(80);
    }
    assert.equal(transfers().length, 0, "the next look is 30 minutes away");
  } finally {
    await close();
  }
});

test("top-ups: a funded funder tops a key under MIN_GAS_USDC up through its own lane", async () => {
  const funderAccount = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
  const eth = marketView({ symbol: "ETH-USD", key: "ETH", price: 4_000 });
  const { st, op, close } = await setup({ markets: [eth], prices: { ETH: { price: 4_000 } }, funder: { account: funderAccount }, opts: { slowTickMs: 50, minGas: 1, topUp: 3 }, balances: { [account.address]: 5n * 10n ** 17n } });
  try {
    await waitFor(async () => (await op.tick(), await sleep(60), st.sent.some((s) => s.functionName === "transfer")), 3_000, "a top-up");
    const t = st.sent.find((s) => s.functionName === "transfer");
    assert.equal(t.to.toLowerCase(), account.address.toLowerCase());
    assert.equal(t.value, 3n * 10n ** 18n);
    assert.equal(t.from, funderAccount.address.toLowerCase());
    await waitFor(() => op.stats.topUps === 1, 2_000, "counted");
  } finally {
    await close();
  }
});

test("a per-market override wins over the Turbo default", async () => {
  const turbo = marketView({ symbol: "BTC-USD-TURBO", key: "BTC", turbo: true, price: 100_000 });
  const { ws, st, close } = await setup({ markets: [turbo], positions: [holding(turbo, 100_000)], prices: { BTC: { price: 100_000 } }, opts: { marketMoveBps: { "BTC-USD-TURBO": 3 } } });
  try {
    ws.push("BTC", 100_020, 100_020); // +2 bp: under the override
    await sleep(250);
    assert.equal(st.sent.length, 0);
    ws.push("BTC", 100_040, 100_040); // +4 bp
    await waitFor(() => st.sent.some((s) => s.functionName === "updatePriceFeeds"), 2_000, "push");
  } finally {
    await close();
  }
});

test("heartbeat: a feed older than HEARTBEAT_SECONDS is pushed on the next pass of the fast loop", async () => {
  const eth = marketView({ symbol: "ETH-USD", key: "ETH", price: 4_000 });
  const { ws, st, op, close } = await setup({ markets: [eth], positions: [holding(eth, 4_000)], prices: { ETH: { price: 4_000, publishTime: Math.floor(Date.now() / 1000) - 61 } } });
  try {
    ws.push("ETH", 4_000, 4_000);
    await sleep(50);
    const sent = nextSend(st, "updatePriceFeeds");
    await op.tick();
    const rec = await sent;
    assert.deepEqual(rec.updates.map((u) => u.key), ["ETH"]);
    assert.ok(rec.updates[0].publishTime >= Math.floor(Date.now() / 1000) - 1);
    await waitFor(() => op.health().rates.publishesPerMin === 1, 1_000, "rate");
    assert.ok(op.health().rates.ticksPerMin >= 1);
  } finally {
    await close();
  }
});

test("one lane: a liquidation and a fill due together go out on consecutive nonces, liquidation first, no push of the same price", async () => {
  const turbo = marketView({ symbol: "BTC-USD-TURBO", key: "BTC", turbo: true, price: 100_000 });
  const btc = marketView({ symbol: "BTC-USD", key: "BTC", price: 100_000 });
  const pos = positionView({ market: turbo, trader, entry: 100_000, margin: 100, size: 100_000, lp: 99_910 });
  const other = "0x00000000000000000000000000000000000000bb";
  const held = positionView({ market: btc, trader: other, isLong: false, entry: 100_000, margin: 1_000, size: 10_000, lp: 109_000 });
  const tp = orderOf({ id: 3, market: btc, trader: other, orderType: 1, isLong: false, trigger: 99_950 });
  const { ws, st, close } = await setup({ markets: [turbo, btc], positions: [pos, held], orders: [tp], prices: { BTC: { price: 100_000 } } });
  try {
    ws.push("BTC", 99_899, 99_901); // through the liquidation, the short's take-profit, and 10 bp from the stored price
    await waitFor(() => st.sent.length >= 2, 2_000, "two transactions");
    await sleep(300);
    assert.deepEqual(st.sent.map((s) => s.nonce), [0, 1]);
    assert.deepEqual(st.sent.map((s) => s.functionName), ["liquidateBatch", "executeOrder"]);
    assert.ok(st.sent.every((s) => s.updates[0]?.price === 99_900), "both carry the price: no separate push");
    // The next move past the threshold of a market still open (the short on BTC-USD: 5 bp) is pushed as usual.
    const push = nextSend(st, "updatePriceFeeds");
    ws.push("BTC", 99_840, 99_840);
    assert.equal((await push).updates[0].price, 99_840);
    assert.equal(st.sent.at(-1).nonce, 2);
  } finally {
    await close();
  }
});

test("slow: the flag rises once crossing-to-execution p95 passes SLOW_P95_MS", async () => {
  const turbo = marketView({ symbol: "BTC-USD-TURBO", key: "BTC", turbo: true, price: 100_000 });
  const pos = positionView({ market: turbo, trader, entry: 100_000, margin: 100, size: 100_000, lp: 99_910 });
  const { ws, st, op, close } = await setup({ markets: [turbo], positions: [pos], prices: { BTC: { price: 100_000 } }, opts: { slowP95Ms: 100 } });
  // Receipts take 300 ms to appear.
  const { getTransactionReceipt } = (await import("./helpers/fake-chain.mjs")).fakeChain();
  void getTransactionReceipt;
  const seen = new Map();
  const realReceipt = st.receipts.get.bind(st.receipts);
  st.receipts.get = (hash) => {
    if (!seen.has(hash)) seen.set(hash, Date.now());
    return Date.now() - seen.get(hash) >= 300 ? realReceipt(hash) : undefined;
  };
  try {
    ws.push("BTC", 99_899, 99_901);
    await waitFor(() => op.health().latency.liquidation.n === 1, 3_000, "sample");
    const h = op.health();
    assert.ok(h.latency.liquidation.p95Ms >= 300, `p95 ${h.latency.liquidation.p95Ms}`);
    assert.ok(h.latency.liquidation.sendP95Ms < 100, "it was sent at once; the chain was slow");
    assert.equal(h.slow, true);
    assert.equal(h.slowThresholdMs, 100);
  } finally {
    await close();
  }
});

test("guard: a 12 bp jump in one second caps new opens on the 5000x Turbo market through the guardian call", async () => {
  const turbo = marketView({ symbol: "BTC-USD-TURBO", key: "BTC", turbo: true, maxLeverage: 5000, price: 100_000 });
  const { ws, st, op, close } = await setup({ markets: [turbo], prices: { BTC: { price: 100_000 } }, opts: { guard: { enabled: true } } });
  try {
    ws.push("BTC", 100_000, 100_000);
    await sleep(2_200); // two 1 s samples at 100,000
    const sent = nextSend(st, "setLeverageGuard");
    ws.push("BTC", 100_120, 100_120);
    const rec = await sent;
    assert.equal(rec.args[0], turbo.id);
    assert.equal(rec.args[1], 1000);
    assert.equal(rec.args[2], 3_000, "for 50 minutes, inside the engine's hour");
    await waitFor(() => op.health().guard.markets["BTC-USD-TURBO"]?.tripped === true, 1_000, "tripped");
    // About 10.6 normal 1 s moves: a jump, and enough to lift the EWMA past twice the normal day too.
    assert.deepEqual(op.health().guard.markets["BTC-USD-TURBO"].reasons, ["vol", "jump"]);
  } finally {
    await close();
  }
});

test("sender: concurrent sends take consecutive nonces; a nonce taken elsewhere is re-read and retried", async () => {
  const { pub, st } = fakeChain();
  const me = account.address.toLowerCase();
  st.nonces.set(me, 5);
  const sender = makeSender({ pub, chainId: 31337, fees: async () => ({ maxFeePerGas: 10n ** 10n, maxPriorityFeePerGas: 10n ** 9n }), receiptPollMs: 5 });
  const call = (id) => sender.send(wallet, { address: ADDR.engine, abi: (await_abi), functionName: "executeOrder", args: [BigInt(id), []], gas: 100_000n });
  const results = await Promise.all([1, 2, 3, 4].map(call));
  assert.deepEqual(st.sent.map((s) => s.nonce), [5, 6, 7, 8]);
  assert.ok(results.every((r) => r.receipt.status === "success"));
  // Another process sends with this key: the chain's next nonce moves on without the sender knowing.
  st.nonces.set(me, st.nonces.get(me) + 2);
  const r = await call(9);
  assert.equal(r.receipt.status, "success");
  assert.equal(st.sent.at(-1).nonce, 11);
  assert.equal(Object.values(sender.status())[0].resyncs, 1);
  assert.equal(sender.spent(me), 5n * 90_000n * 21_000_000_000n, "the gas the five receipts say was paid");
});
const { perpEngineAbi: await_abi } = await import("../src/abi.mjs");
