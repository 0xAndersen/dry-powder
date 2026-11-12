"use client";

import { useEffect, useRef, useState } from "react";
import {
  applyLevels,
  emptyBook,
  median,
  quoteOf,
  replaceSide,
  truncateSide,
  VENUES,
  type Book,
  type Trade,
  type Venue,
  type DepthBase,
  type VenueQuote,
} from "@/lib/depth";

/** The underlyings the depth view follows (DEPTH_BASES). */
export type Underlying = DepthBase;

/** Each exchange's symbol for an underlying; a venue that does not list it is left out (Coinbase has no EUR/USD). */
export const VENUE_SYMBOLS: Record<Underlying, Partial<Record<Venue, string>>> = {
  BTC: { coinbase: "BTC-USD", kraken: "BTC/USD", bitstamp: "btcusd" },
  ETH: { coinbase: "ETH-USD", kraken: "ETH/USD", bitstamp: "ethusd" },
  SOL: { coinbase: "SOL-USD", kraken: "SOL/USD", bitstamp: "solusd" },
  XAU: { coinbase: "PAXG-USD", kraken: "PAXG/USD", bitstamp: "paxgusd" },
  EUR: { kraken: "EUR/USD", bitstamp: "eurusd" },
};

const KRAKEN_DEPTH = 25;
/** A venue whose book has not moved for this long is left out of the median. */
const STALE_MS = 10_000;
const MID_SECONDS = 900;
const MAX_TRADES = 800;
const SNAPSHOT_MS = 250;

export type VenueStatus = { connected: boolean; lastMs: number };

/** Taker flow over a window: dollars bought, sold and the difference (cumulative volume delta). */
export type Flow = { buyUsd: number; sellUsd: number; deltaUsd: number };
export type Flows = { m1: Flow; m5: Flow; m15: Flow };
const EMPTY_FLOW: Flow = { buyUsd: 0, sellUsd: 0, deltaUsd: 0 };

export type DepthSnapshot = {
  underlying: Underlying;
  /** The live books (mutable; read them during the render that received this snapshot). */
  books: Partial<Record<Venue, Book>>;
  quotes: Partial<Record<Venue, VenueQuote | null>>;
  status: Partial<Record<Venue, VenueStatus>>;
  /** Median of the fresh venues' mids: how the keeper's oracle prices it. */
  median: number | null;
  /** One-second medians, oldest first, up to 15 minutes. */
  mids: number[];
  /** The latest trades, newest last. */
  trades: Trade[];
  /** Taker flow over the last 1, 5 and 15 minutes (since the page opened, while shorter). */
  flows: Flows;
  /** Seconds of tape behind `flows` so far (up to 900). */
  tapeSeconds: number;
  version: number;
};

type Handlers = { open: (ws: WebSocket) => void; message: (data: unknown) => void };

/** A socket that reconnects with backoff until closed. Returns its closer. */
function reconnecting(url: string, handlers: Handlers, onState: (connected: boolean) => void): () => void {
  let ws: WebSocket | null = null;
  let closed = false;
  let attempt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const open = () => {
    if (closed) return;
    try {
      ws = new WebSocket(url);
    } catch {
      timer = setTimeout(open, Math.min(30_000, 1_000 * 2 ** attempt++));
      return;
    }
    ws.onopen = () => {
      attempt = 0;
      onState(true);
      handlers.open(ws!);
    };
    ws.onmessage = (event) => {
      try {
        handlers.message(JSON.parse(String(event.data)));
      } catch {
        // A frame we do not read (heartbeats, binary): skipped.
      }
    };
    ws.onclose = () => {
      onState(false);
      if (!closed) timer = setTimeout(open, Math.min(30_000, 1_000 * 2 ** attempt++));
    };
    ws.onerror = () => {
      try {
        ws?.close();
      } catch {
        // Already closing.
      }
    };
  };
  open();
  return () => {
    closed = true;
    if (timer) clearTimeout(timer);
    try {
      ws?.close();
    } catch {
      // Already closed.
    }
  };
}

const num = (x: unknown) => Number(x);
const pairs = (levels: unknown): [number, number][] =>
  Array.isArray(levels) ? levels.map((l) => (Array.isArray(l) ? ([num(l[0]), num(l[1])] as [number, number]) : ([num((l as { price: unknown }).price), num((l as { qty: unknown }).qty)] as [number, number]))) : [];

/** Drops levels more than `pct` away from the mid: Coinbase's snapshot is the whole book, the depth view needs the top. */
function prune(book: Book, mid: number, pct = 0.03) {
  for (const p of book.bids.keys()) if (p < mid * (1 - pct)) book.bids.delete(p);
  for (const p of book.asks.keys()) if (p > mid * (1 + pct)) book.asks.delete(p);
}

/**
 * Live order books and trades for one underlying from Coinbase, Kraken and Bitstamp (the exchanges the oracle prices
 * from), straight from their public WebSockets, with a snapshot for React every 250 ms.
 */
export function useDepthFeeds(underlying: Underlying, enabled = true): DepthSnapshot {
  const books = useRef<Partial<Record<Venue, Book>>>({});
  const status = useRef<Partial<Record<Venue, VenueStatus>>>({});
  const trades = useRef<Trade[]>([]);
  const mids = useRef<number[]>([]);
  // Dollars bought and sold by takers, per second (keyed by unix second), for the flow windows.
  const buckets = useRef<Map<number, { buy: number; sell: number }>>(new Map());
  const [snapshot, setSnapshot] = useState<DepthSnapshot>(() => ({
    underlying,
    books: {},
    quotes: {},
    status: {},
    median: null,
    mids: [],
    trades: [],
    flows: { m1: EMPTY_FLOW, m5: EMPTY_FLOW, m15: EMPTY_FLOW },
    tapeSeconds: 0,
    version: 0,
  }));

  useEffect(() => {
    if (!enabled) return;
    const symbols = VENUE_SYMBOLS[underlying];
    books.current = {};
    status.current = {};
    trades.current = [];
    mids.current = [];
    buckets.current = new Map();
    const startedAt = Date.now();
    const closers: (() => void)[] = [];
    const push = (t: Trade) => {
      if (!(t.price > 0) || !(t.size > 0) || !Number.isFinite(t.t)) return;
      trades.current.push(t);
      if (trades.current.length > MAX_TRADES) trades.current.splice(0, trades.current.length - MAX_TRADES);
      // Bucketed by arrival, so a venue's clock cannot place a trade outside the windows.
      const second = Math.floor(Date.now() / 1000);
      const b = buckets.current.get(second) ?? { buy: 0, sell: 0 };
      if (t.side === "buy") b.buy += t.price * t.size;
      else b.sell += t.price * t.size;
      buckets.current.set(second, b);
    };
    const touch = (venue: Venue) => {
      const s = status.current[venue];
      status.current[venue] = { connected: s?.connected ?? true, lastMs: Date.now() };
    };
    const state = (venue: Venue) => (connected: boolean) => {
      status.current[venue] = { connected, lastMs: status.current[venue]?.lastMs ?? 0 };
      if (!connected) books.current[venue] = emptyBook();
    };

    for (const venue of VENUES) {
      const symbol = symbols[venue];
      if (!symbol) continue;
      books.current[venue] = emptyBook();
      const book = () => (books.current[venue] ??= emptyBook());

      if (venue === "kraken") {
        closers.push(
          reconnecting(
            "wss://ws.kraken.com/v2",
            {
              open: (ws) => {
                ws.send(JSON.stringify({ method: "subscribe", params: { channel: "book", symbol: [symbol], depth: KRAKEN_DEPTH } }));
                ws.send(JSON.stringify({ method: "subscribe", params: { channel: "trade", symbol: [symbol] } }));
              },
              message: (raw) => {
                const j = raw as { channel?: string; type?: string; data?: { bids?: unknown; asks?: unknown; side?: string; price?: number; qty?: number; timestamp?: string }[] };
                if (j.channel === "book" && Array.isArray(j.data)) {
                  const b = book();
                  for (const d of j.data) {
                    if (j.type === "snapshot") {
                      replaceSide(b.bids, pairs(d.bids));
                      replaceSide(b.asks, pairs(d.asks));
                    } else {
                      applyLevels(b.bids, pairs(d.bids));
                      applyLevels(b.asks, pairs(d.asks));
                      truncateSide(b.bids, KRAKEN_DEPTH, true);
                      truncateSide(b.asks, KRAKEN_DEPTH, false);
                    }
                  }
                  b.at = Date.now();
                  touch(venue);
                } else if (j.channel === "trade" && Array.isArray(j.data)) {
                  for (const d of j.data) push({ t: Date.parse(d.timestamp ?? ""), venue, side: d.side === "sell" ? "sell" : "buy", price: num(d.price), size: num(d.qty) });
                  touch(venue);
                }
              },
            },
            state(venue),
          ),
        );
      } else if (venue === "coinbase") {
        closers.push(
          reconnecting(
            "wss://ws-feed.exchange.coinbase.com",
            {
              open: (ws) => ws.send(JSON.stringify({ type: "subscribe", product_ids: [symbol], channels: ["level2_batch", "matches"] })),
              message: (raw) => {
                const j = raw as { type?: string; bids?: unknown; asks?: unknown; changes?: [string, string, string][]; side?: string; price?: string; size?: string; time?: string };
                const b = book();
                if (j.type === "snapshot") {
                  replaceSide(b.bids, pairs(j.bids));
                  replaceSide(b.asks, pairs(j.asks));
                  const q = quoteOf(b);
                  if (q) prune(b, q.mid);
                  b.at = Date.now();
                  touch(venue);
                } else if (j.type === "l2update" && Array.isArray(j.changes)) {
                  for (const [side, p, s] of j.changes) applyLevels(side === "buy" ? b.bids : b.asks, [[num(p), num(s)]]);
                  b.at = Date.now();
                  touch(venue);
                } else if (j.type === "match" || j.type === "last_match") {
                  // Coinbase names the resting (maker) order's side; the taker went the other way.
                  push({ t: Date.parse(j.time ?? ""), venue, side: j.side === "buy" ? "sell" : "buy", price: num(j.price), size: num(j.size) });
                  touch(venue);
                }
              },
            },
            state(venue),
          ),
        );
      } else {
        closers.push(
          reconnecting(
            "wss://ws.bitstamp.net",
            {
              open: (ws) => {
                ws.send(JSON.stringify({ event: "bts:subscribe", data: { channel: `order_book_${symbol}` } }));
                ws.send(JSON.stringify({ event: "bts:subscribe", data: { channel: `live_trades_${symbol}` } }));
              },
              message: (raw) => {
                const j = raw as { event?: string; channel?: string; data?: { bids?: unknown; asks?: unknown; amount?: number | string; price?: number | string; type?: number; microtimestamp?: string } };
                if (j.event === "data" && j.channel?.startsWith("order_book_") && j.data) {
                  const b = book();
                  replaceSide(b.bids, pairs(j.data.bids));
                  replaceSide(b.asks, pairs(j.data.asks));
                  b.at = Date.now();
                  touch(venue);
                } else if (j.event === "trade" && j.data) {
                  push({ t: Number(j.data.microtimestamp) / 1000, venue, side: j.data.type === 1 ? "sell" : "buy", price: num(j.data.price), size: num(j.data.amount) });
                  touch(venue);
                }
              },
            },
            state(venue),
          ),
        );
      }
    }

    let version = 0;
    let lastSecond = 0;
    let ticks = 0;
    const timer = setInterval(() => {
      const now = Date.now();
      const quotes: Partial<Record<Venue, VenueQuote | null>> = {};
      const fresh: number[] = [];
      for (const venue of VENUES) {
        const b = books.current[venue];
        if (!b) continue;
        const q = quoteOf(b);
        quotes[venue] = q;
        if (q && now - b.at < STALE_MS) fresh.push(q.mid);
      }
      const med = median(fresh);
      const second = Math.floor(now / 1000);
      if (med !== null && second !== lastSecond) {
        lastSecond = second;
        mids.current.push(med);
        if (mids.current.length > MID_SECONDS) mids.current.splice(0, mids.current.length - MID_SECONDS);
      }
      ticks += 1;
      if (ticks % 40 === 0 && med !== null) {
        const cb = books.current.coinbase;
        if (cb) prune(cb, med);
      }
      // Taker flow over the windows; buckets older than 15 minutes go.
      const sums = { m1: { buy: 0, sell: 0 }, m5: { buy: 0, sell: 0 }, m15: { buy: 0, sell: 0 } };
      for (const [s, b] of buckets.current) {
        const age = second - s;
        if (age >= 900) {
          buckets.current.delete(s);
          continue;
        }
        for (const [key, span] of [["m1", 60], ["m5", 300], ["m15", 900]] as const) {
          if (age < span) {
            sums[key].buy += b.buy;
            sums[key].sell += b.sell;
          }
        }
      }
      const toFlow = (x: { buy: number; sell: number }): Flow => ({ buyUsd: x.buy, sellUsd: x.sell, deltaUsd: x.buy - x.sell });
      version += 1;
      setSnapshot({
        underlying,
        books: books.current,
        quotes,
        status: { ...status.current },
        median: med,
        mids: mids.current.slice(),
        trades: trades.current.slice(-200),
        flows: { m1: toFlow(sums.m1), m5: toFlow(sums.m5), m15: toFlow(sums.m15) },
        tapeSeconds: Math.min(900, Math.floor((now - startedAt) / 1000)),
        version,
      });
    }, SNAPSHOT_MS);

    return () => {
      clearInterval(timer);
      for (const close of closers) close();
    };
  }, [underlying, enabled]);

  return snapshot;
}
