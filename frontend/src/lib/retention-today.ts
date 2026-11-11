/**
 * "Today": the trader's own plan cues for the Simple home. Only things that are about the trader's positions, alerts
 * and markets: how far each open position is from its stop and from liquidation, alerts close to triggering,
 * scheduled releases that can move the markets they trade, and funding that is unusual for a market they hold.
 * Never movers, trending markets or what other people trade.
 *
 * Pure: no app modules, so `node --test` can import it directly.
 */

export type PositionInput = {
  key: string;
  marketId: string;
  isLong: boolean;
  /** Current mark price (any consistent unit), or null. */
  mark: number | null;
  liquidationPrice: number | null;
  /** The stop-loss trigger, or null when the position has none. */
  stopPrice: number | null;
};

export type PositionCue = {
  key: string;
  marketId: string;
  isLong: boolean;
  /** Fraction of the mark the price can move against the position before the stop fires; null without a stop. */
  toStop: number | null;
  /** The same to liquidation; null when the position cannot be liquidated by price. */
  toLiquidation: number | null;
  /** "close": within 2% of liquidation, or past the stop; "watch": within 5%. */
  tone: "calm" | "watch" | "close";
};

const against = (mark: number, level: number, isLong: boolean): number => (isLong ? (mark - level) / mark : (level - mark) / mark);

/** Distance to stop and to liquidation per position, the closest to liquidation first. */
export function positionCues(positions: readonly PositionInput[]): PositionCue[] {
  const out: PositionCue[] = [];
  for (const p of positions) {
    if (p.mark === null || !(p.mark > 0)) continue;
    const toLiquidation = p.liquidationPrice !== null && p.liquidationPrice > 0 ? Math.max(0, against(p.mark, p.liquidationPrice, p.isLong)) : null;
    const toStop = p.stopPrice !== null && p.stopPrice > 0 ? against(p.mark, p.stopPrice, p.isLong) : null;
    const tone = (toLiquidation !== null && toLiquidation < 0.02) || (toStop !== null && toStop <= 0) ? "close" : toLiquidation !== null && toLiquidation < 0.05 ? "watch" : "calm";
    out.push({ key: p.key, marketId: p.marketId, isLong: p.isLong, toStop, toLiquidation, tone });
  }
  return out.sort((a, b) => (a.toLiquidation ?? Infinity) - (b.toLiquidation ?? Infinity));
}

export type AlertInput = { id: string; marketId: string; price: number; direction: "above" | "below"; firedAt: number | null };
export type AlertCue = { id: string; marketId: string; price: number; direction: "above" | "below"; /** Fraction of the current price still to go. */ away: number };

/** The trader's own price alerts within `near` (default 1%) of triggering, the closest first. */
export function alertCues(alerts: readonly AlertInput[], priceOf: (marketId: string) => number | null, near = 0.01): AlertCue[] {
  const out: AlertCue[] = [];
  for (const a of alerts) {
    if (a.firedAt !== null) continue;
    const price = priceOf(a.marketId);
    if (price === null || !(price > 0)) continue;
    const away = a.direction === "above" ? (a.price - price) / price : (price - a.price) / price;
    if (away >= 0 && away <= near) out.push({ id: a.id, marketId: a.marketId, price: a.price, direction: a.direction, away });
  }
  return out.sort((a, b) => a.away - b.away);
}

/** Annualised funding in basis points from the engine's per-second rate (1e18 scale; positive: longs pay). */
export function fundingAprBps(ratePerSecond: bigint): number {
  return (Number(ratePerSecond) * 365 * 86_400 * 10_000) / 1e18;
}

/** Absolute annualised funding above which a market counts as unusual when there is no history to compare with. */
export const UNUSUAL_APR_BPS = 5_000;
/** With history: at least this much above the market's own typical level, and at least FLOOR_APR_BPS. */
export const UNUSUAL_MULTIPLE = 3;
export const FLOOR_APR_BPS = 1_000;

/**
 * Whether funding is unusual for this market: well above its own recent typical level (median of |funding| over the
 * history, e.g. the indexer's 30 days of hourly samples), or above a fixed level when there is no history.
 */
export function isUnusualFunding(aprBps: number, history: readonly number[] | null): boolean {
  const now = Math.abs(aprBps);
  if (!history || history.length < 24) return now >= UNUSUAL_APR_BPS;
  const sorted = history.map(Math.abs).sort((a, b) => a - b);
  const typical = sorted[Math.floor(sorted.length / 2)] ?? 0;
  return now >= FLOOR_APR_BPS && now >= typical * UNUSUAL_MULTIPLE;
}

export type FundingInput = { marketId: string; aprBps: number; history: readonly number[] | null; /** The trader's side there, if they hold a position. */ isLong: boolean | null };
export type FundingCue = { marketId: string; aprBps: number; /** True when the trader's own position pays it. */ pays: boolean | null };

export function fundingCues(markets: readonly FundingInput[]): FundingCue[] {
  return markets
    .filter((m) => isUnusualFunding(m.aprBps, m.history))
    .map((m) => ({ marketId: m.marketId, aprBps: m.aprBps, pays: m.isLong === null ? null : m.isLong === m.aprBps > 0 }))
    .sort((a, b) => Math.abs(b.aprBps) - Math.abs(a.aprBps));
}

/** Funding a position of `size` (collateral units) pays (positive) or earns every 8 hours at `aprBps`. */
export function fundingPer8h(size: number, aprBps: number, isLong: boolean): number {
  const per8h = (aprBps / 10_000) * (8 / (365 * 24));
  return size * per8h * (isLong ? 1 : -1);
}
