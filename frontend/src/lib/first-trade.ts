// The first trade's rules, as plain functions (no app imports, so they are tested on their own):
// - a modest default leverage until the trader has traded on this network;
// - the result of a close in net terms, after every fee including the keepers', so a loss never reads as a win;
// - leverage above 1000x in Live as an eligibility: a short knowledge check, then it opens 24 hours later.
import type { ClosedTrade } from "./aggregate";

// ─────────────────────────────── Default leverage ───────────────────────────────

/**
 * Where the leverage picker starts. The first trade on a network starts at the lowest preset (2x on every market
 * that goes higher): the trader sees what leverage does before choosing more. Later trades start at 10x where that
 * is a preset, otherwise at the second preset.
 */
export function defaultLeverage(steps: readonly number[], firstTrade: boolean): number {
  if (firstTrade) return steps[0] ?? 1;
  return steps.includes(10) ? 10 : (steps[1] ?? steps[0] ?? 1);
}

// ─────────────────────────────── After a close ───────────────────────────────

export type CloseHow = "liquidated" | "stop" | "take-profit" | "cashed-out";

export type CloseSummary = {
  /** What the trade made or lost after every fee: trading fees and keeper fees. */
  net: bigint;
  /** The price move (and funding), before any fee. */
  priceResult: bigint;
  tradingFees: bigint;
  keeperFees: bigint;
  /** By the net, never by the price move: a positive move that fees turned negative is a loss. */
  outcome: "gain" | "loss" | "even";
  how: CloseHow;
};

/**
 * One closed trade in net terms. `keeperOrders`: keeper executions the trade paid for (the market open, the close or
 * stop that ended it, and on a liquidation the bracket orders whose escrow went to the vault).
 */
export function summarizeClose(trade: Pick<ClosedTrade, "realised" | "fees" | "net">, opts: { executionFee: bigint; keeperOrders: number; how: CloseHow }): CloseSummary {
  const keeperFees = opts.executionFee * BigInt(Math.max(0, opts.keeperOrders));
  const tradingFees = trade.fees ?? trade.realised - trade.net;
  const net = trade.net - keeperFees;
  return {
    net,
    priceResult: trade.realised,
    tradingFees,
    keeperFees,
    outcome: net > 0n ? "gain" : net < 0n ? "loss" : "even",
    how: opts.how,
  };
}

// ─────────────────────────────── Leverage above 1000x (Live) ───────────────────────────────

/** Live: leverage above this needs eligibility. Practice keeps every market's full range open. */
export const ELIGIBILITY_ABOVE = 1_000;
/** A passed check takes effect this long after it (the FCA's 24-hour pattern for a step up in risk). */
export const ELIGIBILITY_DELAY_SECONDS = 24 * 3_600;
/** Two misses in a row: the next try waits this long, and the practice room is the place to learn it. */
export const RETRY_WAIT_SECONDS = 24 * 3_600;

export type EligibilityRecord = {
  /** Unix seconds the check was passed: the higher range opens ELIGIBILITY_DELAY_SECONDS later. */
  passedAt: number | null;
  /** Unix seconds of failed attempts since the last pass (the last few). */
  failures: number[];
};

export const NO_ELIGIBILITY: EligibilityRecord = { passedAt: null, failures: [] };

export type EligibilityState =
  | { state: "none" }
  | { state: "retry-later"; until: number }
  | { state: "pending"; opensAt: number }
  | { state: "eligible"; since: number };

export function eligibilityState(record: EligibilityRecord | undefined, now: number): EligibilityState {
  const r = record ?? NO_ELIGIBILITY;
  if (r.passedAt !== null) {
    const opensAt = r.passedAt + ELIGIBILITY_DELAY_SECONDS;
    return now >= opensAt ? { state: "eligible", since: opensAt } : { state: "pending", opensAt };
  }
  const recent = r.failures.filter((t) => now - t < RETRY_WAIT_SECONDS).sort((a, b) => a - b);
  if (recent.length >= 2) return { state: "retry-later", until: recent[recent.length - 1]! + RETRY_WAIT_SECONDS };
  return { state: "none" };
}

/** The record after an attempt at the check. A pass starts the 24-hour wait; a miss is remembered. */
export function recordAttempt(record: EligibilityRecord | undefined, passed: boolean, now: number): EligibilityRecord {
  const r = record ?? NO_ELIGIBILITY;
  if (passed) return { passedAt: now, failures: [] };
  return { passedAt: null, failures: [...r.failures, now].slice(-5) };
}

/** The highest leverage this trader may pick: the market's, under their own cap, and in Live under 1000x until eligible. */
export function leverageCeiling(opts: { live: boolean; marketMax: number; personalCap: number | null; eligible: boolean }): number {
  let max = opts.marketMax;
  if (opts.personalCap !== null) max = Math.min(max, opts.personalCap);
  if (opts.live && !opts.eligible) max = Math.min(max, ELIGIBILITY_ABOVE);
  return Math.max(1, max);
}

export type CheckQuestion = { id: string; prompt: string; options: readonly { id: string; text: string }[]; answer: string; why: string };

/** Three scenario questions on what a trade above 1000x does: the fuse, the most it can cost, and stops. */
export const KNOWLEDGE_CHECK: readonly CheckQuestion[] = [
  {
    id: "fuse",
    prompt: "At 2000x, how far can the price move against you before the trade closes on its own?",
    options: [
      { id: "a", text: "About 0.045%" },
      { id: "b", text: "About 4.5%" },
      { id: "c", text: "About 45%" },
    ],
    answer: "a",
    why: "A trade closes on its own once it has lost 90% of what you put in: 90% ÷ 2,000 = 0.045%. Prices move that far within seconds.",
  },
  {
    id: "cost",
    prompt: "You put in 20 at 5000x. What is the most this trade can cost you?",
    options: [
      { id: "a", text: "The 20 you put in, plus keeper fees" },
      { id: "b", text: "There is no limit if the price keeps going" },
      { id: "c", text: "0.02% of the 20" },
    ],
    answer: "a",
    why: "You can never lose more than you put in plus fees. At 5000x a 0.018% move takes the whole 20, so plan to lose all of it.",
  },
  {
    id: "stop",
    prompt: "Can a stop-loss limit the loss on a trade above 1000x?",
    options: [
      { id: "a", text: "Yes, set it close and the loss stops there" },
      { id: "b", text: "No: the trade closes on its own before a stop can fill" },
      { id: "c", text: "Only on Turbo markets" },
    ],
    answer: "b",
    why: "Above 100x the distance to liquidation is shorter than the time a keeper needs to fill a stop. What you put in is the stop.",
  },
];

/** True when every question has its right answer. */
export function passesCheck(answers: Readonly<Record<string, string | undefined>>): boolean {
  return KNOWLEDGE_CHECK.every((q) => answers[q.id] === q.answer);
}
