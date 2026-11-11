// A Kraken WS v2 stand-in for tests: acks ticker subscriptions and pushes ticker updates on demand.
import { FEEDS } from "../../src/feeds.mjs";
import { startWsServer } from "./ws-server.mjs";

export async function krakenWs({ refuse = () => false, onSubscribe } = {}) {
  const symbols = new Map(FEEDS.map((f) => [f.key, f.wsSymbol]));
  const server = await startWsServer({
    refuse,
    onConnection: (c) => {
      c.send({ channel: "status", type: "update", data: [{ api_version: "v2", system: "online", version: "2.0.0" }] });
      c.onMessage = (m) => {
        if (m.method !== "subscribe") return;
        if (onSubscribe?.(m, c) === false) return;
        for (const s of m.params.symbol) c.send({ method: "subscribe", result: { channel: "ticker", symbol: s, snapshot: true }, success: true });
        c.subscribed = true;
      };
    },
  });
  return {
    ...server,
    subscribed: () => [...server.clients].some((c) => c.subscribed),
    /** One ticker update (the venue's top of book) to every subscribed client; returns when it was written. */
    push(key, bid, ask, type = "update") {
      for (const c of server.clients) if (c.subscribed) c.send({ channel: "ticker", type, data: [{ symbol: symbols.get(key), bid, bid_qty: 1, ask, ask_qty: 1, last: bid, volume: 10, vwap: bid, low: bid, high: ask, change: 0, change_pct: 0 }] });
      return Date.now();
    },
    heartbeat() {
      for (const c of server.clients) if (c.subscribed) c.send({ channel: "heartbeat" });
    },
  };
}
