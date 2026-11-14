/**
 * The depth view's arithmetic: order books from the exchanges the oracle prices from, merged into one ladder, and the
 * figures a high-leverage trader reads off them (spread, depth, imbalance, taker flow, how far the price moves in a
 * minute against how far it may move before liquidation). Pure functions; the sockets live in use-depth-feeds.
 */

export type Venue = "coinbase" | "kraken" | "bitstamp";
export const VENUES: readonly Venue[] = ["coinbase", "kraken", "bitstamp"];

/** The underlyings the depth view streams books for: our markets' feeds (gold through PAXG, as the oracle prices it). */
export const DEPTH_BASES = ["BTC", "ETH", "SOL", "XAU", "EUR"] as const;
export type DepthBase = (typeof DEPTH_BASES)[number];

/** The underlying whose books price a market: its feed's base, for a market on one feed (a cross has two); else null. */
export function depthBaseOf(base: string | undefined, isCross: boolean): DepthBase | null {
  if (isCross || base === undefined) return null;
  return (DEPTH_BASES as readonly string[]).includes(base) ? (base as DepthBase) : null;
}

/** Each exchange's symbol for an underlying; a venue that does not list it is left out (Coinbase has no EUR/USD). */
export const VENUE_SYMBOLS: Record<DepthBase, Partial<Record<Venue, string>>> = {
  BTC: { coinbase: "BTC-USD", kraken: "BTC/USD", bitstamp: "btcusd" },
  ETH: { coinbase: "ETH-USD", kraken: "ETH/USD", bitstamp: "ethusd" },
  SOL: { coinbase: "SOL-USD", kraken: "SOL/USD", bitstamp: "solusd" },
  XAU: { coinbase: "PAXG-USD", kraken: "PAXG/USD", bitstamp: "paxgusd" },
  EUR: { kraken: "EUR/USD", bitstamp: "eurusd" },
};

/**
 * The venues the oracle's median takes for each underlying: the keeper's defaults (keeper/src/sources.mjs, Coinbase's
 * `products` and Bitstamp's `pairs`; Kraken lists every feed). Gold is Kraken and Coinbase only: the depth view shows
 * Bitstamp's PAXG book, but the keeper does not price from it.
 */
export const ORACLE_VENUES: Record<DepthBase, readonly Venue[]> = {
  BTC: ["coinbase", "kraken", "bitstamp"],
  ETH: ["coinbase", "kraken", "bitstamp"],
  SOL: ["coinbase", "kraken", "bitstamp"],
  XAU: ["coinbase", "kraken"],
  EUR: ["kraken", "bitstamp"],
};

export const VENUE_NAMES: Record<Venue, string> = { coinbase: "Coinbase", kraken: "Kraken", bitstamp: "Bitstamp" };

/** "Coinbase, Kraken and Bitstamp". */
export function venueList(venues: readonly Venue[]): string {
  const names = venues.map((v) => VENUE_NAMES[v]);
  return names.length < 2 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** Venues further apart than this from their median do not count (the keeper's MAX_SOURCE_DEVIATION_BPS). */
export const MAX_DEVIATION_BP = 50;
/** A lone venue counts only this close to the last price two venues agreed on (LONE_SOURCE_DRIFT_BPS). */
export const LONE_DRIFT_BP = 25;

/**
 * The oracle's median from the venues' current prices, by the keeper's rules (keeper/src/sources.mjs,
 * makeMedianSource): two or more venues give the median of those within 50 bp of the median of all (two must be within
 * 50 bp of each other), and fewer than two agreeing give nothing; one venue counts alone only for a feed it is the sole
 * venue of, or one of two whose other is quiet, and then only within 25 bp of the last price two agreed on. `agreed`
 * is true when two or more venues set it: the caller keeps that price as `lastAgreed`. Null where the oracle would
 * publish nothing.
 */
export function oracleMedian(prices: readonly number[], listed: number, lastAgreed: number | null): { value: number; agreed: boolean } | null {
  const ps = prices.filter((p) => Number.isFinite(p) && p > 0);
  if (ps.length === 0) return null;
  if (ps.length === 1) {
    if (listed <= 1) return { value: ps[0]!, agreed: false };
    if (listed >= 3 || lastAgreed === null || !(lastAgreed > 0)) return null;
    return Math.abs(ps[0]! / lastAgreed - 1) * 1e4 <= LONE_DRIFT_BP ? { value: ps[0]!, agreed: false } : null;
  }
  const m = median(ps)!;
  const limit = MAX_DEVIATION_BP / 1e4;
  const agree = ps.length === 2 ? (Math.abs(ps[0]! - ps[1]!) / m <= limit ? ps : []) : ps.filter((p) => Math.abs(p - m) / m <= limit);
  if (agree.length < 2) return null;
  return { value: median(agree)!, agreed: true };
}

/** One value a minute (unix seconds of the minute's start), oldest first: the last one-second median in each minute. */
export type MinuteClose = { time: number; value: number };

/** Folds a one-second median at unix second `t` into the minute closes; keeps at most `keep` minutes. */
export function recordMinute(closes: MinuteClose[], t: number, value: number, keep = 1_440): void {
  const minute = Math.floor(t / 60) * 60;
  const last = closes[closes.length - 1];
  if (last && last.time === minute) last.value = value;
  else if (!last || last.time < minute) closes.push({ time: minute, value });
  else return;
  if (closes.length > keep) closes.splice(0, closes.length - keep);
}

/**
 * The minute closes as a chart line at `bucketSeconds` (a multiple of 60): the last close in each bucket, at the
 * bucket's start, so the line shares the candles' times (a point between them would add a slot to the time scale).
 * A bucket with no sample (the page was in the background) is left blank, not drawn across. `invert` gives 1/x.
 */
export function medianLine(closes: readonly MinuteClose[], bucketSeconds: number, invert = false): ({ time: number; value: number } | { time: number })[] {
  const out: ({ time: number; value: number } | { time: number })[] = [];
  let lastBucket: number | null = null;
  for (const c of closes) {
    const bucket = Math.floor(c.time / bucketSeconds) * bucketSeconds;
    const value = invert ? 1 / c.value : c.value;
    if (lastBucket === bucket) {
      out[out.length - 1] = { time: bucket, value };
      continue;
    }
    if (lastBucket !== null && bucket > lastBucket + bucketSeconds) out.push({ time: lastBucket + bucketSeconds });
    out.push({ time: bucket, value });
    lastBucket = bucket;
  }
  return out;
}

/** A price level drawn on the ladder: the trader's entry, stop, take-profit or liquidation. */
export type LadderMark = { price: number; label: string; tone: "short" | "long" | "warn" | "muted" };

/** The marks inside the ladder row centred on `price` (rows are `step` wide). */
export function marksAt(marks: readonly LadderMark[], price: number, step: number): LadderMark[] {
  return marks.filter((m) => m.price >= price - step / 2 && m.price < price + step / 2);
}

/** Basis points from `from` to `to` in the direction that hurts the position (positive: room left). */
export function roomBp(from: number, to: number, isLong: boolean): number {
  if (!(from > 0)) return NaN;
  return ((isLong ? from - to : to - from) / from) * 1e4;
}

/** Price → size (base units) on one side of one venue's book. */
export type BookSide = Map<number, number>;
export type Book = { bids: BookSide; asks: BookSide; at: number };

export function emptyBook(): Book {
  return { bids: new Map(), asks: new Map(), at: 0 };
}

/** Applies [price, size] changes; a size of 0 removes the level. */
export function applyLevels(side: BookSide, levels: Iterable<readonly [number, number]>): void {
  for (const [price, size] of levels) {
    if (!(price > 0)) continue;
    if (size > 0) side.set(price, size);
    else side.delete(price);
  }
}

/** Replaces a side with a full snapshot. */
export function replaceSide(side: BookSide, levels: Iterable<readonly [number, number]>): void {
  side.clear();
  applyLevels(side, levels);
}

/** Keeps the best `depth` levels (bids highest, asks lowest), as a depth-limited feed expects of its client. */
export function truncateSide(side: BookSide, depth: number, isBid: boolean): void {
  if (side.size <= depth) return;
  const prices = [...side.keys()].sort((a, b) => (isBid ? b - a : a - b));
  for (const p of prices.slice(depth)) side.delete(p);
}

function best(side: BookSide, isBid: boolean): number | null {
  let out: number | null = null;
  for (const p of side.keys()) if (out === null || (isBid ? p > out : p < out)) out = p;
  return out;
}

export type VenueQuote = { bid: number; ask: number; mid: number; spreadBp: number };

/** Best bid and ask; null for an empty or crossed book. */
export function quoteOf(book: Book): VenueQuote | null {
  const bid = best(book.bids, true);
  const ask = best(book.asks, false);
  if (bid === null || ask === null || ask <= bid) return null;
  const mid = (bid + ask) / 2;
  return { bid, ask, mid, spreadBp: ((ask - bid) / mid) * 1e4 };
}

export function median(values: readonly number[]): number | null {
  const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m]! : (v[m - 1]! + v[m]!) / 2;
}

/** A tidy bucket size near `bp` basis points of `price`: 1, 2 or 5 times a power of ten. */
export function stepFor(price: number, bp = 0.5): number {
  const raw = (price * bp) / 1e4;
  if (!(raw > 0)) return 1;
  const pow = 10 ** Math.floor(Math.log10(raw));
  // toPrecision drops float noise (10 × 1e-5 is 9.999999999999999e-5).
  for (const m of [1, 2, 5, 10]) if (raw <= m * pow * (1 + 1e-12)) return Number((m * pow).toPrecision(12));
  return Number((10 * pow).toPrecision(12));
}

export type LadderRow = {
  price: number;
  /** Base units resting at this bucket, by venue. */
  bids: Record<Venue, number>;
  asks: Record<Venue, number>;
  bidTotal: number;
  askTotal: number;
};

const zero = (): Record<Venue, number> => ({ coinbase: 0, kraken: 0, bitstamp: 0 });

/**
 * One ladder from every venue's book: `rows` buckets of `step` either side of `center`, highest price first. Bids
 * round down into their bucket and asks up, so a bucket never shows a bid above an ask from the same venue.
 */
export function ladder(books: Partial<Record<Venue, Book>>, center: number, step: number, rows: number): LadderRow[] {
  const top = Math.ceil(center / step) * step + rows * step;
  const bottom = Math.floor(center / step) * step - rows * step;
  const map = new Map<number, LadderRow>();
  const row = (price: number): LadderRow => {
    const key = Math.round(price / step);
    let r = map.get(key);
    if (!r) {
      r = { price: key * step, bids: zero(), asks: zero(), bidTotal: 0, askTotal: 0 };
      map.set(key, r);
    }
    return r;
  };
  for (const venue of VENUES) {
    const book = books[venue];
    if (!book) continue;
    for (const [p, s] of book.bids) {
      if (p < bottom || p > top) continue;
      const r = row(Math.floor(p / step) * step);
      r.bids[venue] += s;
      r.bidTotal += s;
    }
    for (const [p, s] of book.asks) {
      if (p < bottom || p > top) continue;
      const r = row(Math.ceil(p / step) * step);
      r.asks[venue] += s;
      r.askTotal += s;
    }
  }
  const out: LadderRow[] = [];
  for (let k = Math.round(top / step); k >= Math.round(bottom / step); k -= 1) out.push(map.get(k) ?? { price: k * step, bids: zero(), asks: zero(), bidTotal: 0, askTotal: 0 });
  return out;
}

export type Depth = { bidUsd: number; askUsd: number; imbalance: number | null };

/** Dollar depth resting within `bp` of `center` across the books, and its tilt: +1 all bids, −1 all asks. */
export function depthWithin(books: Partial<Record<Venue, Book>>, center: number, bp: number): Depth {
  const lo = center * (1 - bp / 1e4);
  const hi = center * (1 + bp / 1e4);
  let bidUsd = 0;
  let askUsd = 0;
  for (const venue of VENUES) {
    const book = books[venue];
    if (!book) continue;
    for (const [p, s] of book.bids) if (p >= lo && p <= center) bidUsd += p * s;
    for (const [p, s] of book.asks) if (p <= hi && p >= center) askUsd += p * s;
  }
  const total = bidUsd + askUsd;
  return { bidUsd, askUsd, imbalance: total > 0 ? (bidUsd - askUsd) / total : null };
}

export type Trade = { t: number; venue: Venue; side: "buy" | "sell"; price: number; size: number };

/** Taker flow since `sinceMs`: dollars bought, sold, and the difference (cumulative volume delta). */
export function flow(trades: readonly Trade[], sinceMs: number): { buyUsd: number; sellUsd: number; deltaUsd: number; count: number } {
  let buyUsd = 0;
  let sellUsd = 0;
  let count = 0;
  for (const t of trades) {
    if (t.t < sinceMs) continue;
    count += 1;
    if (t.side === "buy") buyUsd += t.price * t.size;
    else sellUsd += t.price * t.size;
  }
  return { buyUsd, sellUsd, deltaUsd: buyUsd - sellUsd, count };
}

/** Standard deviation of one-second log returns, in basis points, over a run of one-second mids (oldest first). */
export function sigma1sBp(mids: readonly number[]): number | null {
  const r: number[] = [];
  for (let i = 1; i < mids.length; i += 1) {
    const a = mids[i - 1]!;
    const b = mids[i]!;
    if (a > 0 && b > 0) r.push(Math.log(b / a) * 1e4);
  }
  if (r.length < 10) return null;
  const mean = r.reduce((s, x) => s + x, 0) / r.length;
  const v = r.reduce((s, x) => s + (x - mean) ** 2, 0) / (r.length - 1);
  return Math.sqrt(v);
}

/** Standard normal CDF (Zelen and Severo, 1964; error under 1e-7). */
export function normCdf(x: number): number {
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const d = 0.3989422804014327 * Math.exp((-x * x) / 2);
  const p = d * t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return x >= 0 ? 1 - p : p;
}

/**
 * Chance that a driftless price with one-second volatility `sigmaBp` touches a level `distanceBp` away on one side
 * within `seconds` (the reflection principle: 2·(1 − Φ(d / σ√t))). How likely liquidation is in the next minute.
 */
export function touchProbability(distanceBp: number, sigmaBp: number, seconds: number): number {
  if (!(distanceBp > 0)) return 1;
  if (!(sigmaBp > 0) || !(seconds > 0)) return 0;
  return Math.min(1, 2 * (1 - normCdf(distanceBp / (sigmaBp * Math.sqrt(seconds)))));
}

/** The move against a position that liquidates it, in basis points: the band's loss threshold over leverage. */
export function liquidationDistanceBp(leverage: number, thresholdBps: number): number {
  return leverage > 0 ? thresholdBps / leverage : 0;
}
