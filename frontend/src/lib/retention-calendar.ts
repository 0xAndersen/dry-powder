/**
 * Scheduled US macro releases that move USD-quoted markets (FX, gold, crypto): FOMC decisions, CPI and the
 * Employment Situation report (nonfarm payrolls). Dates as the publishers list them, in US Eastern time; sources and
 * the date they were read are in docs/retention.md. Update this list when the Fed or the BLS publish new years.
 *
 *   FOMC  https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm  (statement on the meeting's second day,
 *         usually at 2:00 p.m. ET; each date is tentative until confirmed at the meeting before it)
 *   CPI   https://www.bls.gov/schedule/news_release/cpi.htm     08:30 ET
 *   NFP   https://www.bls.gov/schedule/news_release/empsit.htm  08:30 ET
 *
 * The BLS pages list releases from November 2026 on; earlier 2026 releases had already happened when this was read.
 *
 * Pure: no app modules, so `node --test` can import it directly.
 */

export type MacroKind = "fomc" | "cpi" | "nfp";

export type MacroEvent = { kind: MacroKind; /** Unix seconds (UTC). */ at: number };

export const MACRO_LABEL: Record<MacroKind, string> = {
  fomc: "Fed rate decision (FOMC)",
  cpi: "US inflation (CPI)",
  nfp: "US jobs report (payrolls)",
};

/** [kind, date in ET, time in ET]. */
const SCHEDULE: readonly (readonly [MacroKind, string, string])[] = [
  ["fomc", "2026-01-28", "14:00"],
  ["fomc", "2026-03-18", "14:00"],
  ["fomc", "2026-04-29", "14:00"],
  ["fomc", "2026-06-17", "14:00"],
  ["fomc", "2026-07-29", "14:00"],
  ["fomc", "2026-09-16", "14:00"],
  ["fomc", "2026-10-28", "14:00"],
  ["nfp", "2026-11-06", "08:30"],
  ["cpi", "2026-11-10", "08:30"],
  ["nfp", "2026-12-04", "08:30"],
  ["fomc", "2026-12-09", "14:00"],
  ["cpi", "2026-12-10", "08:30"],
  ["nfp", "2027-01-08", "08:30"],
  ["cpi", "2027-01-13", "08:30"],
  ["fomc", "2027-01-27", "14:00"],
  ["nfp", "2027-02-05", "08:30"],
  ["cpi", "2027-02-11", "08:30"],
  ["nfp", "2027-03-05", "08:30"],
  ["cpi", "2027-03-10", "08:30"],
  ["fomc", "2027-03-17", "14:00"],
  ["nfp", "2027-04-02", "08:30"],
  ["cpi", "2027-04-13", "08:30"],
  ["fomc", "2027-04-28", "14:00"],
  ["nfp", "2027-05-07", "08:30"],
  ["cpi", "2027-05-12", "08:30"],
  ["nfp", "2027-06-04", "08:30"],
  ["fomc", "2027-06-09", "14:00"],
  ["cpi", "2027-06-10", "08:30"],
  ["nfp", "2027-07-02", "08:30"],
  ["cpi", "2027-07-14", "08:30"],
  ["fomc", "2027-07-28", "14:00"],
  ["nfp", "2027-08-06", "08:30"],
  ["cpi", "2027-08-11", "08:30"],
  ["nfp", "2027-09-03", "08:30"],
  ["cpi", "2027-09-14", "08:30"],
  ["fomc", "2027-09-15", "14:00"],
  ["nfp", "2027-10-08", "08:30"],
  ["cpi", "2027-10-14", "08:30"],
  ["fomc", "2027-10-27", "14:00"],
  ["nfp", "2027-11-05", "08:30"],
  ["cpi", "2027-11-10", "08:30"],
  ["nfp", "2027-12-03", "08:30"],
  ["fomc", "2027-12-08", "14:00"],
  ["cpi", "2027-12-10", "08:30"],
];

/** Day of the month of the `n`th Sunday (1-based) of `month` (0-based) in `year`. */
function nthSunday(year: number, month: number, n: number): number {
  const first = new Date(Date.UTC(year, month, 1)).getUTCDay();
  return 1 + ((7 - first) % 7) + (n - 1) * 7;
}

/**
 * US Eastern time to UTC (unix seconds). Daylight time runs from 2:00 on the second Sunday in March to 2:00 on the
 * first Sunday in November (UTC-4); standard time is UTC-5.
 */
export function easternToUtc(date: string, time: string): number {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  const [hh, mm] = time.split(":").map(Number) as [number, number];
  const minutes = hh * 60 + mm;
  const dstStart = nthSunday(y, 2, 2);
  const dstEnd = nthSunday(y, 10, 1);
  const afterStart = m > 3 || (m === 3 && (d > dstStart || (d === dstStart && minutes >= 120)));
  const beforeEnd = m < 11 || (m === 11 && (d < dstEnd || (d === dstEnd && minutes < 120)));
  const offsetHours = afterStart && beforeEnd ? 4 : 5;
  return Date.UTC(y, m - 1, d, hh + offsetHours, mm) / 1000;
}

export const MACRO_EVENTS: readonly MacroEvent[] = SCHEDULE.map(([kind, date, time]) => ({ kind, at: easternToUtc(date, time) }));

/** The last date in the calendar: past it, the card says the calendar needs updating rather than showing nothing. */
export const MACRO_UNTIL = Math.max(...MACRO_EVENTS.map((e) => e.at));

/** Events from `before` seconds ago to `ahead` seconds from `now`, soonest first. */
export function upcomingMacro(now: number, ahead = 36 * 3_600, before = 2 * 3_600, events: readonly MacroEvent[] = MACRO_EVENTS): MacroEvent[] {
  return events.filter((e) => e.at >= now - before && e.at <= now + ahead).sort((a, b) => a.at - b.at);
}
