// A stand-in for Kraken's public REST API (Ticker and OHLC), answering with Kraken's own result-key spellings
// (XXBTZUSD for XBTUSD, ...) so the UI's key matching is exercised, and for its WS v2 ticker channel at /v2
// (top of book, pushed on every price step, nothing for a frozen feed), which the keeper streams from when given
// KRAKEN_WS_URL=ws://127.0.0.1:<port>/v2.
import http from "node:http";
import { FEEDS, PORTS, log } from "./lib.mjs";
import { acceptWebSockets } from "./ws-server.mjs";

const byPair = Object.fromEntries(Object.entries(FEEDS).map(([key, f]) => [f.kraken, { key, resultKey: f.krakenKey }]));
// Kraken's WS v2 symbols.
const WS_SYMBOL = { BTC: "BTC/USD", ETH: "ETH/USD", SOL: "SOL/USD", EUR: "EUR/USD", JPY: "USD/JPY", XAU: "PAXG/USD" };
const bySymbol = Object.fromEntries(Object.entries(WS_SYMBOL).map(([k, s]) => [s, k]));

export function startKrakenMock(model) {
  // A frozen feed looks like a closed market on Kraken: the ticker stops changing, on REST and on the stream
  // alike, at the last values the stream sent.
  const frozenTicker = {};
  const lastSent = {};
  const tickerFor = (key) => {
    if (!model.frozen.has(key)) {
      delete frozenTicker[key];
      return model.ticker(key);
    }
    frozenTicker[key] ??= lastSent[key] ?? { ...model.ticker(key) };
    return frozenTicker[key];
  };
  const wsTicker = (key, t) => {
    const bid = Number(t.bid);
    const ask = Number(t.ask);
    const last = Number(t.last);
    return { symbol: WS_SYMBOL[key], bid, bid_qty: 1.5, ask, ask_qty: 1.5, last, volume: 1000, vwap: last, low: last, high: last, change: 0, change_pct: 0 };
  };
  const clients = new Set();
  // Every subscribed client gets an update for each feed whose top of book moved since the last one sent.
  const push = () => {
    for (const key of Object.keys(WS_SYMBOL)) {
      if (model.frozen.has(key)) continue;
      const t = model.ticker(key);
      const prev = lastSent[key];
      if (prev && prev.bid === t.bid && prev.ask === t.ask) continue;
      lastSent[key] = t;
      for (const c of clients) if (c.symbols.has(key)) c.send({ channel: "ticker", type: "update", data: [wsTicker(key, t)] });
    }
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://x");
    res.setHeader("access-control-allow-origin", "*");
    res.setHeader("content-type", "application/json");
    // Test controls, not part of Kraken. /control/freeze stops or resumes on-chain publishing of one feed (a stale
    // oracle); /control/move shifts a feed's price by a percentage at once.
    if (url.pathname === "/control/freeze") {
      const feed = url.searchParams.get("feed") ?? "";
      if (!FEEDS[feed]) {
        res.statusCode = 400;
        res.end(JSON.stringify({ error: ["unknown feed"] }));
        return;
      }
      model.freeze(feed, url.searchParams.get("on") !== "0");
      tickerFor(feed);
      res.end(JSON.stringify({ frozen: [...model.frozen] }));
      return;
    }
    if (url.pathname === "/control/move") {
      const feed = url.searchParams.get("feed") ?? "";
      const percent = Number(url.searchParams.get("pct"));
      if (!FEEDS[feed] || !Number.isFinite(percent)) {
        res.statusCode = 400;
        res.end(JSON.stringify({ error: ["unknown feed or pct"] }));
        return;
      }
      model.move(feed, percent);
      push();
      res.end(JSON.stringify({ feed, price: model.mid(feed) }));
      return;
    }
    const pairs = (url.searchParams.get("pair") ?? "").split(",").filter(Boolean);
    const unknown = pairs.filter((p) => !byPair[p]);
    if (pairs.length === 0 || unknown.length > 0) {
      res.end(JSON.stringify({ error: ["EQuery:Unknown asset pair"] }));
      return;
    }
    if (url.pathname === "/0/public/Ticker") {
      const result = {};
      for (const pair of pairs) {
        const t = tickerFor(byPair[pair].key);
        result[byPair[pair].resultKey] = { a: [t.ask, "1", "1.000"], b: [t.bid, "1", "1.000"], c: [t.last, "0.01"] };
      }
      res.end(JSON.stringify({ error: [], result }));
      return;
    }
    if (url.pathname === "/0/public/OHLC") {
      const minutes = Number(url.searchParams.get("interval") ?? 1);
      const { key, resultKey } = byPair[pairs[0]];
      const dp = FEEDS[key].price > 1_000 ? 1 : FEEDS[key].price > 10 ? 2 : 5;
      const rows = model.ohlc(key, minutes).map((c) => [
        c.time,
        c.open.toFixed(dp),
        c.high.toFixed(dp),
        c.low.toFixed(dp),
        c.close.toFixed(dp),
        ((c.high + c.low + c.close) / 3).toFixed(dp),
        c.volume.toFixed(4),
        Math.round(c.volume),
      ]);
      res.end(JSON.stringify({ error: [], result: { [resultKey]: rows, last: rows[rows.length - 1][0] } }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: ["EGeneral:Unknown method"] }));
  });

  // Kraken WS v2: {"method":"subscribe","params":{"channel":"ticker","symbol":[...]}} gets an ack per symbol and a
  // snapshot, then updates; a heartbeat every second; {"method":"ping"} gets a pong.
  acceptWebSockets(server, "/v2", (client) => {
    client.symbols = new Set();
    clients.add(client);
    client.onClose = () => clients.delete(client);
    client.send({ channel: "status", type: "update", data: [{ api_version: "v2", connection_id: Date.now(), system: "online", version: "2.0.0" }] });
    client.onMessage = (m) => {
      if (m?.method === "ping") {
        client.send({ method: "pong", req_id: m.req_id, time_in: new Date().toISOString(), time_out: new Date().toISOString() });
        return;
      }
      if (m?.method !== "subscribe" || m.params?.channel !== "ticker") return;
      const keys = (m.params.symbol ?? []).map((s) => bySymbol[s]).filter(Boolean);
      for (const key of keys) {
        client.symbols.add(key);
        client.send({ method: "subscribe", result: { channel: "ticker", symbol: WS_SYMBOL[key], snapshot: true, event_trigger: m.params.event_trigger ?? "trades" }, success: true, time_in: new Date().toISOString(), time_out: new Date().toISOString() });
      }
      client.send({ channel: "ticker", type: "snapshot", data: keys.map((key) => wsTicker(key, tickerFor(key))) });
    };
  });
  const pusher = setInterval(push, 250);
  const heartbeat = setInterval(() => {
    for (const c of clients) if (c.symbols.size) c.send({ channel: "heartbeat" });
  }, 1_000);
  server.on("close", () => {
    clearInterval(pusher);
    clearInterval(heartbeat);
  });

  server.listen(PORTS.kraken, "127.0.0.1", () => log("kraken", `mock Kraken REST on :${PORTS.kraken}, WS v2 ticker on ws://127.0.0.1:${PORTS.kraken}/v2`));
  return server;
}
