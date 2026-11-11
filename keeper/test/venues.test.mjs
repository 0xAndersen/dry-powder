import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { FEEDS } from "../src/feeds.mjs";
import { makeBitstamp, makeCoinbase, makeKraken, makeMedianSource } from "../src/sources.mjs";
import { krakenWs } from "./helpers/kraken-ws.mjs";
import { startWsServer, waitFor } from "./helpers/ws-server.mjs";

const BTC = FEEDS.find((f) => f.key === "BTC");
const ETH = FEEDS.find((f) => f.key === "ETH");

/** Kraken's REST Ticker, answering `book()` ({ BTC: [bid, ask] }) under Kraken's result keys; counts requests. */
async function krakenRest(book) {
  const seen = { requests: 0 };
  const server = createServer((req, res) => {
    seen.requests += 1;
    const result = {};
    for (const [key, [bid, ask]] of Object.entries(book())) {
      const f = FEEDS.find((x) => x.key === key);
      result[f.alt] = { a: [String(ask), "1", "1.000"], b: [String(bid), "1", "1.000"], c: [String(bid), "0.1"], v: ["10", "10"], t: [5, 5] };
    }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ error: [], result }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${server.address().port}`, seen, close: () => new Promise((r) => server.close(r)) };
}

const closed = "http://127.0.0.1:9"; // REST never used in a test that does not set it up

test("Kraken WS v2: subscribes to the ticker's top of book for all six pairs, quotes from it", async () => {
  let sub = null;
  const ws = await krakenWs({ onSubscribe: (m) => void (sub = m) });
  const venue = makeKraken({ restUrl: closed, wsUrl: ws.url });
  const updates = [];
  venue.onUpdate((k) => updates.push(k));
  venue.start();
  try {
    await waitFor(() => ws.clients.size && [...ws.clients][0].subscribed, 3_000, "subscription");
    assert.deepEqual(sub.params.symbol, ["BTC/USD", "ETH/USD", "SOL/USD", "EUR/USD", "USD/JPY", "PAXG/USD"]);
    assert.equal(sub.params.channel, "ticker");
    assert.equal(sub.params.event_trigger, "bbo", "updates on every change of the best bid or offer");
    ws.push("BTC", 100_000, 100_010, "snapshot");
    await waitFor(() => venue.quote(BTC), 2_000, "BTC quote");
    assert.deepEqual([venue.quote(BTC).bid, venue.quote(BTC).ask, venue.quote(BTC).via], [100_000, 100_010, "ws"]);
    ws.push("BTC", 100_020, 100_030);
    await waitFor(() => venue.quote(BTC).bid === 100_020, 2_000, "update");
    assert.ok(updates.filter((k) => k === "BTC").length >= 2, "listeners hear each new price");
    assert.equal(venue.quote(ETH), null, "nothing yet for ETH");
    assert.equal(venue.ok(), true);
    assert.equal(venue.status().via, "ws");
  } finally {
    venue.stop();
    await ws.close();
  }
});

test("Kraken WS v2: a refused book trigger resubscribes with the default trigger", async () => {
  const subs = [];
  const ws = await krakenWs({
    onSubscribe: (m, c) => {
      subs.push(m.params);
      if (m.params.event_trigger) {
        c.send({ method: "subscribe", success: false, error: "EGeneral:Invalid arguments:event_trigger" });
        return false;
      }
      return true;
    },
  });
  const venue = makeKraken({ restUrl: closed, wsUrl: ws.url });
  venue.start();
  try {
    await waitFor(() => subs.length === 2, 3_000, "second subscription");
    assert.equal(subs[1].event_trigger, undefined);
    ws.push("ETH", 3_900, 3_901);
    await waitFor(() => venue.quote(ETH), 2_000, "ETH quote");
  } finally {
    venue.stop();
    await ws.close();
  }
});

test("Coinbase: ticker and heartbeat channels, best bid and ask as the quote", async () => {
  let sub = null;
  const ws = await startWsServer({
    onConnection: (c) => {
      c.onMessage = (m) => {
        sub = m;
        c.send({ type: "subscriptions", channels: [{ name: "ticker", product_ids: m.product_ids }] });
        c.send({ type: "heartbeat", product_id: "BTC-USD", sequence: 1, last_trade_id: 7, time: new Date().toISOString() });
        c.send({ type: "ticker", product_id: "BTC-USD", price: "100005.00", best_bid: "100000.00", best_ask: "100010.00", trade_id: 8, time: new Date().toISOString() });
        c.send({ type: "ticker", product_id: "PAXG-USD", price: "2655.1", best_bid: "2655.0", best_ask: "2655.4", trade_id: 9 });
      };
    },
  });
  const venue = makeCoinbase({ restUrl: closed, wsUrl: ws.url });
  venue.start();
  try {
    await waitFor(() => venue.quote(BTC), 3_000, "BTC quote");
    assert.deepEqual(sub, { type: "subscribe", product_ids: ["BTC-USD", "ETH-USD", "SOL-USD", "PAXG-USD"], channels: ["ticker", "heartbeat"] });
    assert.deepEqual([venue.quote(BTC).bid, venue.quote(BTC).ask], [100_000, 100_010]);
    await waitFor(() => venue.quote(FEEDS.find((f) => f.key === "XAU")), 2_000, "gold through PAXG");
    assert.equal(venue.quote(FEEDS.find((f) => f.key === "JPY")), null, "Coinbase lists no yen");
  } finally {
    venue.stop();
    await ws.close();
  }
});

test("Bitstamp: order book channels, heartbeats, and a reconnect when the server asks", async () => {
  let connections = 0;
  const subs = [];
  const ws = await startWsServer({
    onConnection: (c) => {
      connections += 1;
      c.onMessage = (m) => {
        if (m.event === "bts:heartbeat") {
          c.send({ event: "bts:heartbeat", channel: "", data: { status: "success" } });
          return;
        }
        subs.push(m.data.channel);
        c.send({ event: "bts:subscription_succeeded", channel: m.data.channel, data: {} });
        if (m.data.channel === "order_book_ethusd") {
          c.send({ event: "data", channel: "order_book_ethusd", data: { timestamp: "1", microtimestamp: "1000001", bids: [["3900.1", "2.0"], ["3900.0", "1.0"]], asks: [["3900.5", "1.5"], ["3901.0", "3.0"]] } });
          if (connections === 1) setTimeout(() => c.send({ event: "bts:request_reconnect", channel: "", data: "" }), 50);
        }
      };
    },
  });
  const venue = makeBitstamp({ restUrl: closed, wsUrl: ws.url });
  venue.start();
  try {
    await waitFor(() => venue.quote(ETH), 3_000, "ETH quote");
    assert.deepEqual([venue.quote(ETH).bid, venue.quote(ETH).ask], [3900.1, 3900.5], "the top of the book");
    assert.deepEqual(subs.slice(0, 4), ["order_book_btcusd", "order_book_ethusd", "order_book_solusd", "order_book_eurusd"]);
    await waitFor(() => connections === 2 && subs.length === 8, 3_000, "reconnect and resubscribe");
  } finally {
    venue.stop();
    await ws.close();
  }
});

test("REST fallback: with the stream down quotes come over REST; once it is up, REST stops", async () => {
  let refusing = true;
  const ws = await krakenWs({ refuse: () => refusing });
  let bid = 100_000;
  const rest = await krakenRest(() => Object.fromEntries(FEEDS.map((f) => [f.key, [f.key === "BTC" ? bid : 10, f.key === "BTC" ? bid + 10 : 10.01]])));
  const venue = makeKraken({ restUrl: rest.url, wsUrl: ws.url, restPollMs: 50, quietMs: 300 });
  venue.start();
  const poller = setInterval(() => venue.maybePoll(), 20);
  const pusher = setInterval(() => {
    for (const f of FEEDS) ws.push(f.key, f.key === "BTC" ? bid : 10, f.key === "BTC" ? bid + 10 : 10.01);
  }, 50);
  try {
    await waitFor(() => venue.quote(BTC)?.via === "rest", 3_000, "REST quote");
    assert.equal(venue.ok(), true, "REST alone keeps the venue usable");
    refusing = false;
    bid = 100_100;
    await waitFor(() => venue.quote(BTC)?.via === "ws", 5_000, "stream quote");
    const before = rest.seen.requests;
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(rest.seen.requests, before, "no REST while the stream covers every feed");
    assert.equal(venue.quote(BTC).bid, 100_100);
  } finally {
    clearInterval(poller);
    clearInterval(pusher);
    venue.stop();
    await ws.close();
    await rest.close();
  }
});

test("staleness: a quote not seen within QUOTE_MAX_AGE_MS is dropped; a frozen ticker stays frozen across channels", async () => {
  const ws = await krakenWs();
  let restBook = { BTC: [100_000, 100_010] };
  const rest = await krakenRest(() => restBook);
  const venue = makeKraken({ restUrl: rest.url, wsUrl: ws.url, maxAgeMs: 300, staleMs: 800, quietMs: 150, restPollMs: 60 });
  venue.start();
  try {
    await waitFor(() => ws.clients.size && [...ws.clients][0].subscribed, 3_000, "subscription");
    ws.push("BTC", 100_000, 100_010);
    await waitFor(() => venue.quote(BTC), 2_000, "quote");
    // No more ticker updates, and no REST either: gone after the age limit.
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(venue.quote(BTC), null, "not seen for 400 ms > 300 ms");
    // REST now answers with the same (frozen) book: seen again, but its prices have not changed since the stream's
    // last update, so it goes stale 800 ms after that change, as a closed market should.
    const poller = setInterval(() => venue.maybePoll(), 20);
    try {
      await waitFor(() => venue.quote(BTC)?.via === "rest", 2_000, "REST quote");
      await waitFor(() => venue.quote(BTC) === null, 2_000, "frozen");
      // The market moves again: usable at once.
      restBook = { BTC: [100_050, 100_060] };
      await waitFor(() => venue.quote(BTC)?.bid === 100_050, 2_000, "reopened");
    } finally {
      clearInterval(poller);
    }
  } finally {
    venue.stop();
    await ws.close();
    await rest.close();
  }
});

test("the median of three streams: a venue that goes quiet drops out, the other two carry the price", async () => {
  const servers = await Promise.all([0, 1, 2].map(() => krakenWs()));
  const venues = servers.map((s, i) => ({ ...makeKraken({ restUrl: closed, wsUrl: s.url, maxAgeMs: 300 }), name: `v${i}` }));
  const median = makeMedianSource(venues);
  const heard = [];
  median.onUpdate((key, name) => heard.push(`${key}@${name}`));
  median.start();
  try {
    await waitFor(() => servers.every((s) => s.clients.size && [...s.clients][0].subscribed), 3_000, "subscriptions");
    const quotes = [[100_000, 100_010], [100_004, 100_014], [100_100, 100_110]];
    servers.forEach((s, i) => s.push("BTC", ...quotes[i]));
    await waitFor(() => median.quote(BTC)?.sources === 3, 2_000, "three-way median");
    assert.equal((median.quote(BTC).bid + median.quote(BTC).ask) / 2, 100_009, "the middle mid");
    assert.ok(heard.includes("BTC@v0") && heard.includes("BTC@v2"));
    // The middle venue stops quoting; the two others keep streaming.
    const keep = setInterval(() => {
      servers[0].push("BTC", 100_000, 100_010);
      servers[2].push("BTC", 100_030, 100_040);
    }, 50);
    try {
      await waitFor(() => median.quote(BTC)?.sources === 2, 2_000, "two-way median");
      assert.equal((median.quote(BTC).bid + median.quote(BTC).ask) / 2, 100_020);
    } finally {
      clearInterval(keep);
    }
  } finally {
    median.stop();
    await Promise.all(servers.map((s) => s.close()));
  }
});
