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

async function setup({ markets, positions = [], orders = [], prices, opts = {} }) {
  const ws = await krakenWs();
  const chain = fakeChain({ markets, positions, orders, prices });
  const venue = makeKraken({ restUrl: "http://127.0.0.1:9", wsUrl: ws.url });
  const op = makeOperator({
    pub: chain.pub,
    publisher: wallet,
    keeper: wallet,
    funder: null,
    chainId: 31337,
    addresses: ADDR,
    kraken: makeMedianSource([venue]),
    opts: { minFeeGwei: 2, receiptPollMs: 5, urgentPollMs: 2, bookRefreshMs: 600_000, slowTickMs: 3_600_000, settleEpochs: false, heartbeatSeconds: 60, moveBps: 5, turboMoveBps: 1, ...opts },
    log: () => {},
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

test("publish thresholds are per market: 1 bp moves a Turbo feed, a Standard one waits for 5 bp", async () => {
  const turbo = marketView({ symbol: "BTC-USD-TURBO", key: "BTC", turbo: true, price: 100_000 });
  const eth = marketView({ symbol: "ETH-USD", key: "ETH", price: 4_000 });
  const { ws, st, close } = await setup({ markets: [turbo, eth], prices: { BTC: { price: 100_000 }, ETH: { price: 4_000 } } });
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

test("a per-market override wins over the Turbo default", async () => {
  const turbo = marketView({ symbol: "BTC-USD-TURBO", key: "BTC", turbo: true, price: 100_000 });
  const { ws, st, close } = await setup({ markets: [turbo], prices: { BTC: { price: 100_000 } }, opts: { marketMoveBps: { "BTC-USD-TURBO": 3 } } });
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
  const { ws, st, op, close } = await setup({ markets: [eth], prices: { ETH: { price: 4_000, publishTime: Math.floor(Date.now() / 1000) - 61 } } });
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
    // The next move past the Turbo threshold is pushed as usual.
    const push = nextSend(st, "updatePriceFeeds");
    ws.push("BTC", 99_880, 99_880);
    assert.equal((await push).updates[0].price, 99_880);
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
    const sent = nextSend(st, "guardMaxLeverage");
    ws.push("BTC", 100_120, 100_120);
    const rec = await sent;
    assert.equal(rec.args[0], turbo.id);
    assert.equal(rec.args[1], 1000);
    const now = Math.floor(Date.now() / 1000);
    assert.ok(Number(rec.args[2]) >= now + 2_990 && Number(rec.args[2]) <= now + 3_001, "until: 50 minutes, inside the engine's hour");
    await waitFor(() => op.health().guard.markets["BTC-USD-TURBO"]?.tripped === true, 1_000, "tripped");
    // About 10.6 normal 1 s moves: a jump, and enough to lift the EWMA past twice the normal day too.
    assert.deepEqual(op.health().guard.markets["BTC-USD-TURBO"].reasons, ["vol", "jump"]);
  } finally {
    await close();
  }
});

test("sender: concurrent sends take consecutive nonces; a nonce taken elsewhere is re-read and retried", async () => {
  const { pub, st } = fakeChain();
  st.nonce = 5;
  const sender = makeSender({ pub, chainId: 31337, fees: async () => ({ maxFeePerGas: 10n ** 10n, maxPriorityFeePerGas: 10n ** 9n }), receiptPollMs: 5 });
  const call = (id) => sender.send(wallet, { address: ADDR.engine, abi: (await_abi), functionName: "executeOrder", args: [BigInt(id), []], gas: 100_000n });
  const results = await Promise.all([1, 2, 3, 4].map(call));
  assert.deepEqual(st.sent.map((s) => s.nonce), [5, 6, 7, 8]);
  assert.ok(results.every((r) => r.receipt.status === "success"));
  // Another process sends with this key: the chain's next nonce moves on without the sender knowing.
  st.nonce += 2;
  const r = await call(9);
  assert.equal(r.receipt.status, "success");
  assert.equal(st.sent.at(-1).nonce, 11);
  assert.equal(Object.values(sender.status())[0].resyncs, 1);
});
const { perpEngineAbi: await_abi } = await import("../src/abi.mjs");
