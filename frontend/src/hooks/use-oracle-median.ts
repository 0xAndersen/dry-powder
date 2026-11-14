"use client";

import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { ORACLE_VENUES, VENUE_SYMBOLS, oracleMedian, recordMinute, type DepthBase, type MinuteClose, type Venue } from "@/lib/depth";
import { reconnecting, VENUE_WS } from "@/lib/venue-socket";

/**
 * How long a venue's last price counts. Kraken's ticker follows the top of its book (`event_trigger: "bbo"`): a quiet
 * socket means an unchanged book, and a minute unchanged is a closed market, as the keeper treats it. Coinbase's ticker
 * comes with each trade, and Bitstamp's (its live trades: its socket has no bid and ask without the book), so their last
 * price ages with every second without a trade.
 */
const MAX_AGE_MS: Record<Venue, number> = { kraken: 60_000, coinbase: 15_000, bitstamp: 15_000 };
/** A price unchanged this long is a closed market and does not count (the keeper's STALE_FEED_MS). */
const UNCHANGED_MS = 60_000;
/** The line shows while a median came within this long; after that it and its caption hide. */
const LIVE_MS = 5_000;

/** One median, at a unix second. */
export type MedianSample = { time: number; value: number };

type Tape = {
  closes: MinuteClose[];
  /** The last price two venues agreed on: a lone venue counts only near it (the keeper's rule). */
  lastAgreed: number | null;
  lastAt: number;
  listeners: Set<(s: MedianSample) => void>;
};

/** Kept for the page's life, per underlying: switching markets and back keeps the line since the page opened. */
const tapes = new Map<DepthBase, Tape>();
function tapeOf(base: DepthBase): Tape {
  let tape = tapes.get(base);
  if (!tape) {
    tape = { closes: [], lastAgreed: null, lastAt: 0, listeners: new Set() };
    tapes.set(base, tape);
  }
  return tape;
}

const subscribeVisibility = (onChange: () => void) => {
  document.addEventListener("visibilitychange", onChange);
  return () => document.removeEventListener("visibilitychange", onChange);
};

const mid = (bid: unknown, ask: unknown) => {
  const b = Number(bid);
  const a = Number(ask);
  return b > 0 && a >= b ? (b + a) / 2 : NaN;
};

/** One venue's public ticker for one symbol; `onPrice` gets its mid (Kraken, Coinbase) or last trade (Bitstamp). */
function openTicker(venue: Venue, symbol: string, onPrice: (price: number) => void, onState: (connected: boolean) => void): () => void {
  if (venue === "kraken") {
    let trigger: "bbo" | null = "bbo";
    const subscribe = (ws: WebSocket) =>
      ws.send(JSON.stringify({ method: "subscribe", params: { channel: "ticker", symbol: [symbol], snapshot: true, ...(trigger ? { event_trigger: trigger } : {}) } }));
    return reconnecting(
      VENUE_WS.kraken,
      {
        open: subscribe,
        message: (raw, ws) => {
          const j = raw as { channel?: string; data?: { symbol?: string; bid?: unknown; ask?: unknown }[]; method?: string; success?: boolean; error?: unknown };
          if (j.channel === "ticker" && Array.isArray(j.data)) {
            for (const d of j.data) if (d.symbol === symbol) onPrice(mid(d.bid, d.ask));
          } else if (j.method === "subscribe" && j.success === false && trigger && /event_trigger|param/i.test(String(j.error ?? ""))) {
            // An API without the book trigger: the default (on trades) still carries the top of the book.
            trigger = null;
            subscribe(ws);
          }
        },
      },
      onState,
    );
  }
  if (venue === "coinbase") {
    return reconnecting(
      VENUE_WS.coinbase,
      {
        // Coinbase closes a connection that has not subscribed within a few seconds.
        open: (ws) => ws.send(JSON.stringify({ type: "subscribe", product_ids: [symbol], channels: ["ticker"] })),
        message: (raw) => {
          const j = raw as { type?: string; product_id?: string; best_bid?: unknown; best_ask?: unknown };
          if (j.type === "ticker" && j.product_id === symbol) onPrice(mid(j.best_bid, j.best_ask));
        },
      },
      onState,
    );
  }
  const channel = `live_trades_${symbol}`;
  return reconnecting(
    VENUE_WS.bitstamp,
    {
      open: (ws) => ws.send(JSON.stringify({ event: "bts:subscribe", data: { channel } })),
      message: (raw, ws) => {
        const j = raw as { event?: string; channel?: string; data?: { price?: unknown } };
        if (j.event === "trade" && j.channel === channel) onPrice(Number(j.data?.price));
        else if (j.event === "bts:request_reconnect") ws.close();
      },
    },
    onState,
  );
}

export type OracleMedian = {
  /** A median came within the last few seconds. The chart draws the line, and says what it is, only then. */
  live: boolean;
  /** The venues the oracle takes for this underlying (none without one). */
  venues: readonly Venue[];
  /** The last median of each minute since the page opened, oldest first; the current minute last. */
  closes: () => readonly MinuteClose[];
  /** Calls `cb` with each one-second median; returns the unsubscriber. */
  subscribe: (cb: (s: MedianSample) => void) => () => void;
};

const NONE: readonly MinuteClose[] = [];

/**
 * The oracle's median for `base` (null: none), computed in the browser once a second from the public tickers of the
 * venues the keeper prices it from (ORACLE_VENUES), by the keeper's rules (oracleMedian). Light by design, for phones:
 * ticker channels only (no books), no React render per second (the chart subscribes and draws), one close kept per
 * minute, and the sockets closed while the page is in the background.
 */
export function useOracleMedian(base: DepthBase | null): OracleMedian {
  const hidden = useSyncExternalStore(subscribeVisibility, () => document.visibilityState === "hidden", () => false);
  // Which underlying is live: a market switch reads as not live at once, before the new feed says otherwise.
  const [liveFor, setLiveFor] = useState<DepthBase | null>(null);
  const live = base !== null && liveFor === base;

  useEffect(() => {
    if (base === null) return;
    const tape = tapeOf(base);
    const setLive = (on: boolean) => setLiveFor((prev) => (on ? base : prev === base ? null : prev));
    setLive(Date.now() - tape.lastAt <= LIVE_MS);
    if (hidden) return;
    const venues = ORACLE_VENUES[base].filter((v) => VENUE_SYMBOLS[base][v] !== undefined);
    const quotes: Partial<Record<Venue, { price: number; seenAt: number; changedAt: number }>> = {};
    const up: Partial<Record<Venue, boolean>> = {};
    const closers = venues.map((venue) =>
      openTicker(
        venue,
        VENUE_SYMBOLS[base][venue]!,
        (price) => {
          if (!(price > 0) || !Number.isFinite(price)) return;
          const now = Date.now();
          const q = quotes[venue];
          if (q && q.price === price) q.seenAt = now;
          else quotes[venue] = { price, seenAt: now, changedAt: now };
        },
        (connected) => {
          up[venue] = connected;
          if (!connected) delete quotes[venue];
        },
      ),
    );
    const timer = setInterval(() => {
      const now = Date.now();
      const prices: number[] = [];
      for (const v of venues) {
        const q = quotes[v];
        if (up[v] && q && now - q.seenAt <= MAX_AGE_MS[v] && now - q.changedAt <= UNCHANGED_MS) prices.push(q.price);
      }
      const m = oracleMedian(prices, venues.length, tape.lastAgreed);
      if (m === null) {
        if (now - tape.lastAt > LIVE_MS) setLive(false);
        return;
      }
      if (m.agreed) tape.lastAgreed = m.value;
      const sample = { time: Math.floor(now / 1000), value: m.value };
      recordMinute(tape.closes, sample.time, m.value);
      tape.lastAt = now;
      setLive(true);
      for (const cb of tape.listeners) cb(sample);
    }, 1_000);
    return () => {
      clearInterval(timer);
      for (const close of closers) close();
    };
  }, [base, hidden]);

  return useMemo<OracleMedian>(() => {
    if (base === null) return { live: false, venues: [], closes: () => NONE, subscribe: () => () => {} };
    const tape = tapeOf(base);
    return {
      live,
      venues: ORACLE_VENUES[base],
      closes: () => tape.closes,
      subscribe: (cb) => {
        tape.listeners.add(cb);
        return () => {
          tape.listeners.delete(cb);
        };
      },
    };
  }, [base, live]);
}
