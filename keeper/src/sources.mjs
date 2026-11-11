// Several exchanges behind one price: the publisher signs the median of the venues that agree, so a single
// venue's order book cannot move the venue's price (the failure mode that let one trader pull ~$1.28M out of a
// 1000x venue priced from a single book's midpoint in October 2026).
//
// Each venue streams its prices over a WebSocket (Kraken WS v2 ticker, Coinbase's ticker channel, Bitstamp's
// order book) and falls back to its REST ticker, per feed, whenever the stream is down or has said nothing about a
// feed for `quietMs`. Every source exposes { name, poll(), quote(feed) -> { bid, ask, at } | null }, plus, for
// venues: start(), stop(), maybePoll(), ok(), onUpdate(cb) and status().
import { FEEDS } from "./feeds.mjs";
import { openStream } from "./stream.mjs";

export const KRAKEN_REST_URL = "https://api.kraken.com";
export const KRAKEN_WS_URL = "wss://ws.kraken.com/v2";
export const COINBASE_REST_URL = "https://api.exchange.coinbase.com";
export const COINBASE_WS_URL = "wss://ws-feed.exchange.coinbase.com";
export const BITSTAMP_REST_URL = "https://www.bitstamp.net";
export const BITSTAMP_WS_URL = "wss://ws.bitstamp.net";

const UA = { "user-agent": "dry-powder-keeper" };

/**
 * One venue's latest quote per feed, from whichever channel saw it last.
 *
 * A quote is usable while it was seen within `maxAgeMs` (at most `staleMs`) and its bid or ask changed within
 * `staleMs`: a ticker frozen for that long is a closed market (FX at the weekend) and is never published, whether it
 * reaches us over the stream or over REST. Change is judged on the prices across channels, so switching from the
 * stream to REST cannot make a frozen ticker look alive again.
 *
 * REST runs when the stream is not healthy, or for the feeds the stream has been quiet about for `quietMs`, at
 * most every `restPollMs`; with no stream at all, every `restPollMs`.
 *
 * @param {object} spec  { name, keys: feed keys this venue lists, restPoll(keys) -> [{ key, bid, ask, fp }],
 *                         stream?: { url, onOpen(send, subscribed), onMessage(msg, ctx, observe), ping?, pingMs? } }
 */
export function makeVenue(spec, { staleMs = 60_000, maxAgeMs = 5_000, quietMs = 2_000, restPollMs = 2_000, wsStaleMs = 10_000, log = () => {}, now = Date.now, WebSocketImpl } = {}) {
  const { name, keys } = spec;
  const ageLimit = Math.min(maxAgeMs, staleMs);
  const state = new Map(); // key -> { bid, ask, at, changedAt, fp, via }
  const lastWs = new Map(); // key -> last stream observation time
  const listeners = new Set();
  const counts = { wsQuotes: 0, restPolls: 0, restFailures: 0 };
  let stream = null;
  let polling = false;
  let lastPollAt = 0;
  let lastRestOkAt = 0;
  let lastRestError = null;

  const usable = (q, t) => q && q.bid > 0 && q.ask > 0 && t - q.at <= ageLimit && t - q.changedAt <= staleMs;

  function observe(key, bid, ask, fp, via) {
    if (!keys.includes(key) || !(bid > 0) || !(ask > 0)) return;
    const t = now();
    const prev = state.get(key);
    const wasUsable = usable(prev, t);
    const changed = !prev || prev.bid !== bid || prev.ask !== ask || (prev.via === via && prev.fp !== fp);
    state.set(key, { bid, ask, at: t, changedAt: changed ? t : prev.changedAt, fp, via });
    if (via === "ws") {
      lastWs.set(key, t);
      counts.wsQuotes += 1;
    }
    // Listeners re-read the median: only a new price, or a feed coming back, can change it.
    if (!prev || prev.bid !== bid || prev.ask !== ask || !wasUsable) for (const cb of listeners) cb(key);
  }

  async function restPoll(which = keys) {
    counts.restPolls += 1;
    lastPollAt = now();
    try {
      const rows = await spec.restPoll(which);
      for (const r of rows) observe(r.key, r.bid, r.ask, r.fp, "rest");
      lastRestOkAt = now();
      lastRestError = null;
    } catch (e) {
      counts.restFailures += 1;
      lastRestError = String(e?.message ?? e).slice(0, 200);
      throw e;
    }
  }

  const streamFresh = (key, t) => stream?.healthy() && t - (lastWs.get(key) ?? 0) <= quietMs;

  return {
    name,
    keys,
    streamUrl: spec.stream?.url ?? null,
    /** REST, now, for every feed; throws when the venue's REST API failed (the primary's failure counts). */
    poll: () => restPoll(keys),
    /** Opens the stream (if the venue has one). */
    start() {
      if (stream || !spec.stream?.url) return;
      stream = openStream({
        name,
        url: spec.stream.url,
        staleMs: wsStaleMs,
        ping: spec.stream.ping,
        pingMs: spec.stream.pingMs,
        WebSocketImpl,
        log,
        now,
        onOpen: (send) => spec.stream.onOpen(send),
        onMessage: (msg, ctx) => spec.stream.onMessage(msg, ctx, observe, (why) => log("stream", `${name}: ${why}`)),
      });
    },
    stop() {
      stream?.close();
      stream = null;
    },
    /** REST fallback where the stream does not cover a feed right now; never blocks, at most every restPollMs. */
    maybePoll() {
      const t = now();
      if (polling || t - lastPollAt < restPollMs) return null;
      const which = keys.filter((k) => !streamFresh(k, t));
      if (which.length === 0) return null;
      polling = true;
      return restPoll(which)
        .catch(() => undefined)
        .finally(() => {
          polling = false;
        });
    },
    /** The venue is reachable: its stream is up, or its REST API answered within the last 15 s. */
    ok() {
      return Boolean(stream?.healthy()) || now() - lastRestOkAt <= 15_000;
    },
    onUpdate(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    quote(feed) {
      const q = state.get(feed.key);
      return usable(q, now()) ? q : null;
    },
    status() {
      const t = now();
      const ages = {};
      for (const k of keys) {
        const q = state.get(k);
        ages[k] = q ? { ageMs: t - q.at, via: q.via, usable: usable(q, t) } : null;
      }
      const s = stream?.status();
      return {
        via: stream?.healthy() ? "ws" : "rest",
        ws: s ? { state: s.state, connects: s.connects, reconnects: s.reconnects, messages: s.messages, lastMessageAgoMs: s.lastMessageAgoMs, lastError: s.lastError } : null,
        rest: { polls: counts.restPolls, failures: counts.restFailures, lastOkAgoMs: lastRestOkAt ? t - lastRestOkAt : null, lastError: lastRestError },
        wsQuotes: counts.wsQuotes,
        feeds: ages,
      };
    },
  };
}

const num = (x) => (x === null || x === undefined || x === "" ? NaN : Number(x));

/** Kraken: REST Ticker (all pairs in one request) and the WS v2 ticker channel, top of book. */
export function makeKraken({ restUrl = KRAKEN_REST_URL, wsUrl = KRAKEN_WS_URL, feeds = FEEDS, ...opts } = {}) {
  const bySymbol = new Map(feeds.map((f) => [f.wsSymbol, f.key]));
  let trigger = "bbo";
  const subscribe = (send) =>
    send({ method: "subscribe", params: { channel: "ticker", symbol: feeds.map((f) => f.wsSymbol), snapshot: true, ...(trigger ? { event_trigger: trigger } : {}) } });
  return makeVenue(
    {
      name: "kraken",
      keys: feeds.map((f) => f.key),
      async restPoll(keys) {
        const list = feeds.filter((f) => keys.includes(f.key));
        const r = await fetch(`${restUrl}/0/public/Ticker?pair=${list.map((f) => f.pair).join(",")}`, { signal: AbortSignal.timeout(8_000), headers: UA });
        if (!r.ok) throw new Error(`kraken http ${r.status}`);
        const j = await r.json();
        if (j.error?.length) throw new Error(`kraken ${j.error[0]}`);
        const rows = [];
        for (const f of list) {
          const k = j.result?.[f.alt] ?? j.result?.[f.pair];
          if (k) rows.push({ key: f.key, bid: +k.b[0], ask: +k.a[0], fp: [k.a?.[0], k.b?.[0], k.c?.[0], k.v?.[0], k.t?.[0]].join("|") });
        }
        return rows;
      },
      stream: wsUrl && {
        url: wsUrl,
        onOpen: subscribe,
        onMessage(msg, ctx, observe, note) {
          if (msg?.channel === "ticker" && Array.isArray(msg.data)) {
            for (const d of msg.data) {
              const key = bySymbol.get(d.symbol);
              if (key) observe(key, num(d.bid), num(d.ask), `${d.bid}|${d.ask}|${d.last}|${d.volume}`, "ws");
            }
            return;
          }
          if (msg?.method === "subscribe" && msg.success === false) {
            note(`subscribe refused: ${msg.error ?? JSON.stringify(msg).slice(0, 160)}`);
            // Older API versions do not know the book trigger: the default (trades) still streams the top of book.
            if (trigger && /event_trigger|param/i.test(String(msg.error ?? ""))) {
              trigger = null;
              subscribe(ctx.send);
            }
            return;
          }
          if (msg?.channel === "status" && Array.isArray(msg.data) && msg.data[0]?.system && msg.data[0].system !== "online") note(`system ${msg.data[0].system}`);
        },
      },
    },
    opts,
  );
}

/** Coinbase Exchange: REST ticker (one request per product) and the public ticker + heartbeat channels. */
export function makeCoinbase({ restUrl = COINBASE_REST_URL, wsUrl = COINBASE_WS_URL, products = { BTC: "BTC-USD", ETH: "ETH-USD", SOL: "SOL-USD", XAU: "PAXG-USD" }, ...opts } = {}) {
  const byProduct = new Map(Object.entries(products).map(([k, p]) => [p, k]));
  return makeVenue(
    {
      name: "coinbase",
      keys: Object.keys(products),
      async restPoll(keys) {
        const rows = [];
        let failures = 0;
        await Promise.all(
          keys.map(async (key) => {
            try {
              const r = await fetch(`${restUrl}/products/${products[key]}/ticker`, { signal: AbortSignal.timeout(5_000), headers: UA });
              if (!r.ok) throw new Error(`http ${r.status}`);
              const j = await r.json();
              rows.push({ key, bid: num(j.bid), ask: num(j.ask), fp: `${j.bid}|${j.ask}|${j.trade_id ?? ""}` });
            } catch {
              // One product failing leaves the others usable.
              failures += 1;
            }
          }),
        );
        if (keys.length > 0 && failures === keys.length) throw new Error("coinbase: no product answered");
        return rows;
      },
      stream: wsUrl && {
        url: wsUrl,
        // Coinbase closes a connection that has not subscribed within a few seconds.
        onOpen: (send) => send({ type: "subscribe", product_ids: Object.values(products), channels: ["ticker", "heartbeat"] }),
        onMessage(msg, ctx, observe, note) {
          if (msg?.type === "ticker") {
            const key = byProduct.get(msg.product_id);
            if (key) observe(key, num(msg.best_bid), num(msg.best_ask), `${msg.best_bid}|${msg.best_ask}|${msg.trade_id ?? ""}`, "ws");
            return;
          }
          if (msg?.type === "error") note(`error: ${msg.message ?? ""} ${msg.reason ?? ""}`.trim());
        },
      },
    },
    opts,
  );
}

/** Bitstamp: REST ticker (one request per pair) and the order book channels (top of book). */
export function makeBitstamp({ restUrl = BITSTAMP_REST_URL, wsUrl = BITSTAMP_WS_URL, pairs = { BTC: "btcusd", ETH: "ethusd", SOL: "solusd", EUR: "eurusd" }, ...opts } = {}) {
  const byPair = new Map(Object.entries(pairs).map(([k, p]) => [p, k]));
  return makeVenue(
    {
      name: "bitstamp",
      keys: Object.keys(pairs),
      async restPoll(keys) {
        const rows = [];
        let failures = 0;
        await Promise.all(
          keys.map(async (key) => {
            try {
              const r = await fetch(`${restUrl}/api/v2/ticker/${pairs[key]}/`, { signal: AbortSignal.timeout(5_000), headers: UA });
              if (!r.ok) throw new Error(`http ${r.status}`);
              const j = await r.json();
              rows.push({ key, bid: num(j.bid), ask: num(j.ask), fp: `${j.bid}|${j.ask}|${j.timestamp ?? ""}` });
            } catch {
              failures += 1;
            }
          }),
        );
        if (keys.length > 0 && failures === keys.length) throw new Error("bitstamp: no pair answered");
        return rows;
      },
      stream: wsUrl && {
        url: wsUrl,
        onOpen(send) {
          for (const p of Object.values(pairs)) send({ event: "bts:subscribe", data: { channel: `order_book_${p}` } });
        },
        // Bitstamp only talks when a book changes; its heartbeat keeps a quiet connection provably alive.
        ping: () => ({ event: "bts:heartbeat" }),
        pingMs: 5_000,
        onMessage(msg, ctx, observe, note) {
          if (msg?.event === "data" && typeof msg.channel === "string" && msg.channel.startsWith("order_book_")) {
            const key = byPair.get(msg.channel.slice("order_book_".length));
            const d = msg.data ?? {};
            if (key) observe(key, num(d.bids?.[0]?.[0]), num(d.asks?.[0]?.[0]), `${d.bids?.[0]?.[0]}|${d.asks?.[0]?.[0]}|${d.microtimestamp ?? d.timestamp ?? ""}`, "ws");
            return;
          }
          if (msg?.event === "bts:request_reconnect") {
            ctx.reconnect("server asked to reconnect");
            return;
          }
          if (msg?.event === "bts:error") note(`error: ${msg.data?.message ?? JSON.stringify(msg.data ?? {}).slice(0, 160)}`);
        },
      },
    },
    opts,
  );
}

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const n = s.length;
  return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
};

/**
 * Combines sources into one price source. For each feed:
 * - two or more fresh sources: the median mid of the sources within `maxDeviationBps` of the median of all, with the
 *   widest half-spread among them as the band; if fewer than two agree, no quote at all (nothing gets published, so
 *   a disagreement can only pause a market, never misprice it);
 * - one fresh source: its quote only where a lone venue is expected (a feed only one venue lists, or one of two
 *   listing venues quiet, as FX on weekends), and then only within `loneDriftBps` of the last price two venues
 *   agreed on. A feed three or more venues list needs two of them: two venues gone at once (an outage, or someone
 *   degrading two public APIs) pauses it instead of letting the third set the price unchecked.
 * Only each source's latest usable quote counts (seen within its age limit, changed within STALE_FEED_MS).
 * `primary` (the first source) must be reachable, as before; the others are best effort.
 */
export function makeMedianSource(sources, { maxDeviationBps = 50, loneDriftBps = 25, onDisagree, onLone } = {}) {
  const [primary, ...others] = sources;
  const usableQuote = (q) => q && q.bid > 0 && q.ask > 0 && q.ask >= q.bid;
  /** The last mid at least two venues agreed on, per feed. */
  const consensus = new Map();
  const keyOf = (feed) => (typeof feed === "string" ? feed : feed?.key);
  const listing = (feed) => sources.filter((s) => !Array.isArray(s.keys) || s.keys.includes(keyOf(feed))).length;
  return {
    name: sources.map((s) => s.name ?? "source").join("+"),
    sources,
    async poll() {
      await Promise.all([primary.poll(), ...others.map((s) => s.poll().catch(() => undefined))]);
    },
    start() {
      for (const s of sources) s.start?.();
    },
    stop() {
      for (const s of sources) s.stop?.();
    },
    /** REST fallbacks that are due (non-blocking). */
    maybePoll() {
      return Promise.all(sources.map((s) => s.maybePoll?.()).filter(Boolean));
    },
    /** The primary venue is reachable (stream up or REST answering). */
    ok() {
      return primary.ok ? primary.ok() : true;
    },
    /** `cb(feedKey, sourceName)` whenever a source's quote for a feed changes. */
    onUpdate(cb) {
      for (const s of sources) s.onUpdate?.((key) => cb(key, s.name));
    },
    status() {
      return Object.fromEntries(sources.map((s) => [s.name, s.status?.() ?? null]));
    },
    quote(feed) {
      const quotes = sources.map((s) => s.quote(feed)).filter(usableQuote);
      if (quotes.length === 0) return null;
      if (quotes.length === 1) {
        const listed = listing(feed);
        if (listed <= 1) return quotes[0];
        const last = consensus.get(keyOf(feed));
        const mid = (quotes[0].bid + quotes[0].ask) / 2;
        const drift = last ? Math.abs(mid / last - 1) * 10_000 : Infinity;
        if (listed >= 3 || drift > loneDriftBps) {
          onLone?.(feed, { listed, driftBps: Number.isFinite(drift) ? drift : null });
          return null;
        }
        return quotes[0];
      }
      const mids = quotes.map((q) => (q.bid + q.ask) / 2);
      const m = median(mids);
      const limit = maxDeviationBps / 10_000;
      // Two venues: they must agree with each other (each is only half the gap from their own median).
      const agree =
        quotes.length === 2
          ? Math.abs(mids[0] - mids[1]) / m <= limit
            ? quotes
            : []
          : quotes.filter((_, i) => Math.abs(mids[i] - m) / m <= limit);
      if (agree.length < 2) {
        onDisagree?.(feed, mids);
        return null;
      }
      const mid = median(agree.map((q) => (q.bid + q.ask) / 2));
      const half = Math.max(...agree.map((q) => (q.ask - q.bid) / 2));
      consensus.set(keyOf(feed), mid);
      return { bid: mid - half, ask: mid + half, at: Math.min(...agree.map((q) => q.at)), sources: agree.length };
    },
  };
}
