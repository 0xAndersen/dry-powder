// The exchanges' public WebSockets, mocked inside the browser (Playwright's routeWebSocket), for the steps and
// screenshots that need the venues' feeds: nothing leaves the machine. Prices follow the local Kraken mock's ticker
// (the same price model the chain and the candles use), each venue a few basis points off it, as real venues are.
//
// Speaks what the app subscribes to: Kraken WS v2 (ticker, book, trade), Coinbase Exchange (ticker, level2_batch,
// matches) and Bitstamp v2 (live_trades_, order_book_). Without this, the browser's sockets to the exchanges fail,
// which is the state the rest of the e2e run checks.
import { KRAKEN_URL } from "./lib.mjs";

/** The app's symbols per venue (src/lib/depth.ts VENUE_SYMBOLS) and the Kraken mock's REST pair for each base. */
const SYMBOLS = {
  kraken: { "BTC/USD": "BTC", "ETH/USD": "ETH", "SOL/USD": "SOL", "PAXG/USD": "XAU", "EUR/USD": "EUR" },
  coinbase: { "BTC-USD": "BTC", "ETH-USD": "ETH", "SOL-USD": "SOL", "PAXG-USD": "XAU" },
  bitstamp: { btcusd: "BTC", ethusd: "ETH", solusd: "SOL", paxgusd: "XAU", eurusd: "EUR" },
};
const REST = { BTC: ["XBTUSD", "XXBTZUSD"], ETH: ["ETHUSD", "XETHZUSD"], SOL: ["SOLUSD", "SOLUSD"], XAU: ["PAXGUSD", "PAXGUSD"], EUR: ["EURUSD", "ZEURZUSD"] };

/** Each venue's offset from the Kraken mock's mid and its half spread, in basis points. */
const DEFAULT_SHAPE = { kraken: { offsetBp: 0, halfBp: 0.5 }, coinbase: { offsetBp: 2, halfBp: 0.3 }, bitstamp: { offsetBp: 1.2, halfBp: 0.9 } };

const URLS = { kraken: /^wss:\/\/ws\.kraken\.com\//, coinbase: /^wss:\/\/ws-feed\.exchange\.coinbase\.com/, bitstamp: /^wss:\/\/ws\.bitstamp\.net/ };

const dpOf = (p) => (p > 1_000 ? 1 : p > 10 ? 2 : 5);

/**
 * Routes the three venues' sockets of a browser context to the mock. `shape` changes a venue's offset and spread;
 * `venues` limits which venues answer (the others are left unrouted, so they fail as they do in the rest of the run).
 * Returns { stop(), frames() } (frames: how many messages the mock sent, per venue).
 */
export async function routeVenues(context, { krakenUrl = KRAKEN_URL, shape = DEFAULT_SHAPE, venues = ["kraken", "coinbase", "bitstamp"] } = {}) {
  const mids = {};
  let stopped = false;
  const poll = async () => {
    const pairs = Object.values(REST).map(([p]) => p).join(",");
    try {
      const r = await fetch(`${krakenUrl}/0/public/Ticker?pair=${pairs}`);
      const j = await r.json();
      for (const [base, [, key]] of Object.entries(REST)) {
        const t = j.result?.[key];
        if (t) mids[base] = (Number(t.a[0]) + Number(t.b[0])) / 2;
      }
    } catch {
      // The stack is gone: the sockets keep their last prices.
    }
  };
  await poll();
  const poller = setInterval(() => void poll(), 500);
  const counts = { kraken: 0, coinbase: 0, bitstamp: 0 };
  const timers = new Set();

  const quote = (venue, base) => {
    const mid0 = mids[base];
    if (!(mid0 > 0)) return null;
    const { offsetBp, halfBp } = shape[venue];
    // A little noise of each venue's own, so the median wanders between them.
    const mid = mid0 * (1 + (offsetBp + (Math.random() - 0.5) * 0.6) / 1e4);
    const dp = dpOf(mid);
    const round = (x) => Number(x.toFixed(dp));
    return { bid: round(mid * (1 - halfBp / 1e4)), ask: round(mid * (1 + halfBp / 1e4)), mid, dp };
  };
  const levels = (q, side) => {
    const out = [];
    for (let i = 0; i < 25; i += 1) {
      const step = q.mid * (0.3 + i * 0.05) * 1e-4 * i;
      const price = Number((side === "bid" ? q.bid - step : q.ask + step).toFixed(q.dp));
      out.push([price, Number(((2_000 + Math.random() * 120_000) / q.mid).toFixed(6))]);
    }
    return out;
  };
  const every = (ms, fn) => {
    const id = setInterval(fn, ms);
    timers.add(id);
    return () => {
      clearInterval(id);
      timers.delete(id);
    };
  };

  const handlers = {
    kraken(ws) {
      const subs = { ticker: new Set(), book: new Set(), trade: new Set() };
      const send = (m) => {
        counts.kraken += 1;
        ws.send(JSON.stringify(m));
      };
      const ticker = (symbol) => {
        const q = quote("kraken", SYMBOLS.kraken[symbol]);
        return q && { symbol, bid: q.bid, bid_qty: 1.2, ask: q.ask, ask_qty: 0.8, last: q.bid, volume: 1000, vwap: q.mid, low: q.bid, high: q.ask, change: 0, change_pct: 0, timestamp: new Date().toISOString() };
      };
      ws.onMessage((raw) => {
        const m = JSON.parse(String(raw));
        if (m?.method !== "subscribe") return;
        const channel = m.params?.channel;
        for (const symbol of m.params?.symbol ?? []) {
          if (!SYMBOLS.kraken[symbol] || !subs[channel]) continue;
          subs[channel].add(symbol);
          send({ method: "subscribe", result: { channel, symbol, snapshot: true }, success: true, time_in: new Date().toISOString(), time_out: new Date().toISOString() });
          if (channel === "ticker") {
            const t = ticker(symbol);
            if (t) send({ channel: "ticker", type: "snapshot", data: [t] });
          }
        }
      });
      const stopTicks = every(250, () => {
        for (const symbol of subs.ticker) {
          const t = ticker(symbol);
          if (t) send({ channel: "ticker", type: "update", data: [t] });
        }
        for (const symbol of subs.book) {
          const q = quote("kraken", SYMBOLS.kraken[symbol]);
          if (q) send({ channel: "book", type: "snapshot", data: [{ symbol, bids: levels(q, "bid").map(([price, qty]) => ({ price, qty })), asks: levels(q, "ask").map(([price, qty]) => ({ price, qty })), checksum: 0 }] });
        }
        for (const symbol of subs.trade) {
          const q = quote("kraken", SYMBOLS.kraken[symbol]);
          if (q && Math.random() < 0.6) {
            const buy = Math.random() < 0.5;
            send({ channel: "trade", type: "update", data: [{ symbol, side: buy ? "buy" : "sell", price: buy ? q.ask : q.bid, qty: Number(((500 + Math.random() * 40_000) / q.mid).toFixed(6)), ord_type: "market", trade_id: counts.kraken, timestamp: new Date().toISOString() }] });
          }
        }
      });
      const stopBeat = every(1_000, () => send({ channel: "heartbeat" }));
      ws.onClose(() => {
        stopTicks();
        stopBeat();
      });
    },

    coinbase(ws) {
      const subs = { ticker: new Set(), level2_batch: new Set(), matches: new Set() };
      const send = (m) => {
        counts.coinbase += 1;
        ws.send(JSON.stringify(m));
      };
      ws.onMessage((raw) => {
        const m = JSON.parse(String(raw));
        if (m?.type !== "subscribe") return;
        for (const channel of m.channels ?? []) for (const p of m.product_ids ?? []) if (subs[channel] && SYMBOLS.coinbase[p]) subs[channel].add(p);
        send({ type: "subscriptions", channels: Object.entries(subs).filter(([, s]) => s.size).map(([name, s]) => ({ name, product_ids: [...s] })) });
      });
      let seq = 1;
      const stopTicks = every(250, () => {
        const now = new Date().toISOString();
        for (const p of subs.ticker) {
          const q = quote("coinbase", SYMBOLS.coinbase[p]);
          if (q && Math.random() < 0.7) send({ type: "ticker", sequence: seq++, product_id: p, price: String(q.ask), best_bid: String(q.bid), best_bid_size: "0.5", best_ask: String(q.ask), best_ask_size: "0.4", side: "buy", time: now, trade_id: seq, last_size: "0.01" });
        }
        for (const p of subs.level2_batch) {
          const q = quote("coinbase", SYMBOLS.coinbase[p]);
          if (q) send({ type: "snapshot", product_id: p, bids: levels(q, "bid").map(([a, b]) => [String(a), String(b)]), asks: levels(q, "ask").map(([a, b]) => [String(a), String(b)]) });
        }
        for (const p of subs.matches) {
          const q = quote("coinbase", SYMBOLS.coinbase[p]);
          if (q && Math.random() < 0.6) {
            const makerBuy = Math.random() < 0.5;
            send({ type: "match", trade_id: seq++, side: makerBuy ? "buy" : "sell", size: String(((500 + Math.random() * 30_000) / q.mid).toFixed(6)), price: String(makerBuy ? q.bid : q.ask), product_id: p, sequence: seq, time: now });
          }
        }
      });
      ws.onClose(stopTicks);
    },

    bitstamp(ws) {
      const subs = { live_trades_: new Set(), order_book_: new Set() };
      const send = (m) => {
        counts.bitstamp += 1;
        ws.send(JSON.stringify(m));
      };
      ws.onMessage((raw) => {
        const m = JSON.parse(String(raw));
        if (m?.event === "bts:heartbeat") return send({ event: "bts:heartbeat", channel: "", data: { status: "success" } });
        if (m?.event !== "bts:subscribe") return;
        const channel = String(m.data?.channel ?? "");
        for (const prefix of Object.keys(subs)) {
          if (channel.startsWith(prefix) && SYMBOLS.bitstamp[channel.slice(prefix.length)]) {
            subs[prefix].add(channel.slice(prefix.length));
            send({ event: "bts:subscription_succeeded", channel, data: {} });
          }
        }
      });
      let id = 1;
      const stopTicks = every(300, () => {
        const micro = String(Date.now() * 1000);
        for (const pair of subs.live_trades_) {
          const q = quote("bitstamp", SYMBOLS.bitstamp[pair]);
          if (q && Math.random() < 0.5) {
            const sell = Math.random() < 0.5;
            const price = sell ? q.bid : q.ask;
            const amount = Number(((300 + Math.random() * 20_000) / q.mid).toFixed(8));
            send({ event: "trade", channel: `live_trades_${pair}`, data: { id: id++, timestamp: micro.slice(0, 10), amount, amount_str: String(amount), price, price_str: String(price), type: sell ? 1 : 0, microtimestamp: micro } });
          }
        }
        for (const pair of subs.order_book_) {
          const q = quote("bitstamp", SYMBOLS.bitstamp[pair]);
          if (q) send({ event: "data", channel: `order_book_${pair}`, data: { timestamp: micro.slice(0, 10), microtimestamp: micro, bids: levels(q, "bid").map(([a, b]) => [String(a), String(b)]), asks: levels(q, "ask").map(([a, b]) => [String(a), String(b)]) } });
        }
      });
      ws.onClose(stopTicks);
    },
  };

  const open = new Set();
  for (const venue of venues) {
    await context.routeWebSocket(URLS[venue], (ws) => {
      if (stopped) return ws.close();
      open.add(ws);
      ws.onClose(() => open.delete(ws));
      handlers[venue](ws);
    });
  }

  return {
    frames: () => ({ ...counts }),
    /** The venues go away: open sockets close, and new ones close as soon as they open (an exchange out of reach). */
    stop() {
      stopped = true;
      clearInterval(poller);
      for (const id of timers) clearInterval(id);
      timers.clear();
      for (const ws of open) ws.close().catch(() => {});
      open.clear();
    },
  };
}
