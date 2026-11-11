# Retention: reasons to come back that reward good habits

Dry Powder's retention layer borrows the habit machinery (a cue, an easy action, feedback, stored value) and leaves
the slot machinery out. The market already supplies an unpredictable reward, P&L, so nothing here adds another one:
no points, no confetti, no win streaks, no movers. Every feature rewards process (stops, reviews, practice), and
every feature has a harm guardrail and a metric to watch.

The evidence behind each choice is the behavioural research pack (habit formation, Duolingo's streak results, the
UK Gambling Commission's rules, the OSC, FCA and IOSCO findings on trading-app gamification). Its rule numbers
(F37, N-2, S-4, …) are cited below.

## What it is, where it lives

| Feature | Where | Code |
| --- | --- | --- |
| Risk Desk | Simple's "Your money" panel, the wallet menu, Portfolio, the review page, Settings | `components/retention/risk-desk.tsx`, `lib/retention-limits.ts` |
| Order refusal | every order path: Simple's trade sheet, the Advanced ticket, the trade widget | `hooks/use-risk-limits.ts` |
| Session check | everywhere but the widget | `components/retention/session-check.tsx`, `lib/retention-session.ts` |
| Your week | `/review`, linked from "Your money", Portfolio, Today, the palette and the Monday reminder | `components/retention/review-screen.tsx`, `lib/retention-week.ts` |
| Process streak | a chip in "Your money", on Portfolio and the review page | `lib/retention-week.ts` (`computeStreak`) |
| Today | the Simple home, between your trades and the markets | `components/retention/today-card.tsx`, `lib/retention-today.ts`, `lib/retention-calendar.ts` |
| Notification budget | the app's notify path, and the push relay | `lib/retention-notify.ts`, `lib/notify.ts`, `keeper/src/push.mjs` |

`components/retention/retention-layer.tsx` (mounted once in the shell) keeps the desk's rules running, runs the
session check, records closed trades for the streak, sends the Monday reminder and hosts the Risk Desk sheet. State
lives in this browser (`lib/retention-store.ts` lists the keys), like the journal and the challenges.

## Risk Desk

Limits presented as a pro desk, not as a warning label: the research's core finding on protective tools is that
uptake is tiny unless they are defaults and read as tools for everyone, like seatbelts.

- **Daily loss limit.** New positions stop for the rest of the UTC day once today's result reaches the loss: closed
  trades since 00:00 UTC after fees and funding, liquidations at their margin, plus what open positions are down now
  (the FTMO way: equity, not only realised). Closing and managing positions always works.
- **Daily margin budget.** The most new margin put up per UTC day (opens, additions, margin added; closes do not
  refill it). The app refuses new positions once it is used up. With one-tap trading on, the desk also enforces it
  on-chain through the trading account's per-day agent budget (`AgentAccount.setAgentBudget`): the desk shows the
  key's on-chain budget and applies the desk's with one wallet confirmation. It never loosens an on-chain budget
  that is already tighter.
- **Session check**: see below.
- **Pause.** One day, one week, 30 days, or until lifted. Lifting takes 48 hours from when you ask (the Monzo
  gambling-block pattern). The pause is enforced by this app on this device, on every screen; the contracts do not
  know about it, so another app, a script or the SDK could still trade. The desk says so.
- **Cool-off after a liquidation**, the existing rule (no new positions for 15 minutes to 4 hours), now shown on the
  desk with its status.
- **Asymmetric friction.** Lowering a limit (or adding one, or lengthening the cool-off) is instant. Raising one
  (or removing it, or shortening the cool-off) takes effect 24 hours after the request; asking again restarts the
  wait, and the pending change can be cancelled. A guard rolls back a limit raised anywhere else (another screen,
  another tab) and schedules it the same way.
- **On by default for new traders.** A new trader who starts in Simple (the root's default) gets a 100 tUSDC daily
  loss limit, a 1,000 tUSDC daily margin budget, a one-hour cool-off and an hourly session check. A trader who had
  set limits in Settings keeps them. Anyone who picks Advanced on the first visit, has trading history in this
  browser (journal, alerts, challenges, one-tap trading, push, chart lines, follows), or has open positions or
  trades today on the account, starts with the limits off, one tap away. The personal leverage cap stays where it was (Settings) and
  applies at once both ways: it shapes the ticket's choices rather than refusing a trade.

| Habit it builds | Harm guardrail | Metric to watch |
| --- | --- | --- |
| Deciding the day's risk before trading, and stopping when it is spent | Raising limits waits 24 hours; a pause takes 48 hours to lift; the refusal says why and when it lifts, never "raise your limit to keep trading" | Limit adoption (share of active traders with a daily loss limit), raise requests (down), sessions ending within the limit, re-entry within 60 minutes after a liquidation (down) |

## Session check

Every N minutes of active trading (default 60; off, 30, 60, 90 or 120), a small card shows how long you have been
trading and the session's net result (closed trades after fees and funding, and open positions now), and offers a
10-minute break. Active trading means the app is in front of you and you hold a position or traded in the last 30
minutes; a laptop that slept does not add an hour. The card is informative, not blocking: "Keep going" is one tap.
A break refuses new positions for ten minutes; closing still works.

| Habit it builds | Harm guardrail | Metric to watch |
| --- | --- | --- |
| Noticing time and the running result (the UK's session display rule) | No guilt or loss framing; the evidence on short breaks is mixed (cravings rose after 3- and 8-minute breaks in one study), so measure before making them longer or mandatory | Breaks taken per check, sessions over three hours (down), trading between 00:00 and 05:00 local (down), trades in the 15 minutes after "Keep going" |

## Your week (`/review`)

A two-minute weekly review, Monday to Sunday UTC (F29): net result after fees and funding, trades, the share that
carried a stop, the biggest loss and what a stop did or would have done, time spent trading in this browser, how many
trades have a journal note, and one thing to try next week. "Mark this week reviewed" counts for the streak; last
week can still be reviewed until the end of this one (repair, S-5).

- **A stop** counts when a stop-loss guarded the trade when it ended (or closed it). Linked orders are cancelled in
  the exit's own transaction, so that cancellation does not count as removing the stop; a stop taken off earlier
  does. A trade whose open is outside the history read is "not known" and left out of the share.
- **What the stop would have done**, for the biggest loss: closed by its stop (the loss you planned for); a stop was
  in place but the trade closed before the stop was reached, or was liquidated before it filled; no stop, and a stop at half the margin (Simple's "Stop at half") would
  have closed it at about half the margin plus its fees; or no stop, but the loss stayed under half the margin, so
  such a stop changes nothing. It is about limiting a loss, never "if you had held".
- **One thing to try**, from the week's facts in this order: lower leverage after a liquidation; a stop on every
  trade; sizing when the biggest loss is three times the typical one; a session length after 10 hours; a journal
  line per trade; otherwise keep the same process.
- **Data**: the account's events from the chain (read back to two days before the week, so trades opened just
  before it are complete), the journal's notes, sessions recorded here, and while the history loads the indexer's
  daily figures (`stats.json`, `lib/stats-file.ts`).
- **Monday reminder**, opt-in (N-1, N-9): at 09:00 local time, in the app when it is open and through the push relay
  while it is closed (when push is on: `POST /review` on the relay). Only after a week with trades, once a week,
  never at night. East of UTC, where Monday 09:00 comes before the UTC week ends, it waits for the end (Auckland
  gets it at 13:00). The app and the relay tag it the same way, so it never shows twice.

| Habit it builds | Harm guardrail | Metric to watch |
| --- | --- | --- |
| A weekly review ritual anchored to a stable cue (Wood and Neal; habits take about 66 days, so weeks, not days) | No P&L ranking, no comparison with others, P&L reported neutrally in net terms; the reminder is opt-in and only after a week with trades | Weekly review completion, review-streak lengths, D7/D30 counted on meaningful actions (a review counts, a trade alone does not), stop attachment the week after a review |

## Process streaks

Weekly and forgiving (S-1 to S-8), counted only for good process, never for volume, P&L or trade count:

- A week **counts** when every closed trade (of known stop status) carried a stop, when it was reviewed, or when a
  practice challenge ran.
- A **quiet week** (no trades, no practice) only waits.
- One **freeze** a month (UTC, by the week's Monday) covers a week that traded but did not count: the streak carries
  on.
- Without a freeze left, the streak **pauses**: it keeps its count and resumes with the next week that counts. The
  count never goes down, so there is nothing to lose and nothing to alarm about.
- The current week and last week stay open (a late review repairs last week), so a week is never judged early.
- The chip says "Process streak: 3 weeks" (or "paused", or "starts this week"). No streak notifications, no
  countdowns, no "don't lose it" copy, and never next to a loss or on an order ticket.

| Habit it builds | Harm guardrail | Metric to watch |
| --- | --- | --- |
| Stops on every trade and a weekly review, kept up over weeks (Duolingo: a low bar and forgiveness raised long streaks by over 40%) | Counts process only; no monetary value attaches (S-12); no alarms or guilt copy (S-7); quiet weeks never cost anything | Share of weeks that count, stop attachment (up), stop integrity (stops removed while losing, down), trade count per counted week (must not rise because of the streak) |

## Today

A short daily card on the Simple home with the trader's own plan cues (F33, F51), and nothing else:

- each open trade's distance to its stop and to closing on its own (liquidation), the closest first, with a nudge
  when a trade has no stop;
- the trader's price alerts within 1% of triggering;
- scheduled US releases (FOMC, CPI, payrolls) in the next day and a half that can move the markets they trade
  (every USD-priced market: all but the crosses), with "check your stops first";
- funding that is unusual for a market they hold or trade: three times its own typical level over the indexer's 30
  days of hourly samples (when another page already loaded them), otherwise above 50% a year; for a position held,
  what it pays or earns every 8 hours;
- where today stands against the daily loss limit, and the desk's refusal when there is one.

No big movers, no trending markets, no popularity lists and no pushes from it.

| Habit it builds | Harm guardrail | Metric to watch |
| --- | --- | --- |
| Checking the plan (stops, liquidation distance, scheduled risk) before trading | Only the trader's own positions, alerts and markets; macro events are shown as a reason to check stops, never as a reason to trade | Stops added within 10 minutes of a "no stop" cue, liquidation rate of positions held through a scheduled release, trades opened in the 15 minutes after the card (watch only) |

### Release calendar sources

Read on 11 November 2026. US Eastern times converted to UTC with US daylight time (second Sunday in March to first
Sunday in November).

- FOMC: [Meeting calendars, statements, and minutes](https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm),
  Federal Reserve. 2026: Jan 27-28, Mar 17-18, Apr 28-29, Jun 16-17, Jul 28-29, Sep 15-16, Oct 27-28, Dec 8-9.
  2027: Jan 26-27, Mar 16-17, Apr 27-28, Jun 8-9, Jul 27-28, Sep 14-15, Oct 26-27, Dec 7-8. The calendar shows the
  decision on the meeting's second day; "each meeting date is tentative until confirmed at the meeting immediately
  preceding it". The 2:00 p.m. ET statement time is the Fed's usual release time, not listed on that page.
- CPI: [Schedule of releases for the Consumer Price Index](https://www.bls.gov/schedule/news_release/cpi.htm), BLS,
  08:30 ET: Nov 10 and Dec 10 2026; Jan 13, Feb 11, Mar 10, Apr 13, May 12, Jun 10, Jul 14, Aug 11, Sep 14,
  Oct 14, Nov 10 and Dec 10 2027.
- Payrolls: [Schedule of releases for the Employment Situation](https://www.bls.gov/schedule/news_release/empsit.htm),
  BLS, 08:30 ET: Nov 6 and Dec 4 2026; Jan 8, Feb 5, Mar 5, Apr 2, May 7, Jun 4, Jul 2, Aug 6, Sep 3, Oct 8, Nov 5
  and Dec 3 2027.

The BLS pages list releases from November 2026 on; earlier 2026 releases had already happened and are not in the
file. Past the last date the card says the calendar needs updating. Update `lib/retention-calendar.ts` when the Fed
and the BLS publish 2028.

## Notification budget

At most 6 notifications a day reach the phone or desktop (N-2), in priority order: liquidation warnings and
liquidations always come through (and count, so lower kinds give way); then the trader's own price alerts, fills,
stops and closes; then the weekly review (which leaves one slot for the trader's own alerts); then alerts about
traders they follow (which leave two). The review and follows also wait out quiet hours, 23:00 to 07:00 local (N-7).
The in-app toast always shows; only the system notification is held.

- In the app: `notify()` takes a slot (`takeNotificationSlot`) before it shows a system notification; callers can
  name the kind, otherwise the tag decides (`liq-` risk, `follow-` social, `review-` review, anything else own).
- In the push relay: the same rule per subscription and UTC day, with the higher kind sent first within each tick;
  liquidation warnings are never held.
- The cap is a product rule, not a setting: raising it needs a reason and sign-off (Duolingo's "protect the
  channel"; IOSCO's good practice on not driving volume).

| Habit it builds | Harm guardrail | Metric to watch |
| --- | --- | --- |
| A channel the trader trusts, because what arrives is about their own risk | Liquidation risk is never held; no marketing, mover or social-proof pushes exist to hold | Non-safety pushes per user per week, opt-out rate, trades within 15 minutes of a non-safety push (IOSCO: at least 25% more trading within 15 minutes of a notification), held notifications per day |

## Experiment policy

The primary metric is weekly active healthy traders (active, within their own limits, no harm marker). Every change
to this layer must be non-inferior on the guardrails: first-week liquidation rate, escalation after a loss (next
trade at twice the size or leverage), stop integrity, re-deposit within 60 minutes of a liquidation, and the share
of revenue from accounts with two or more harm markers. A variant that raises trading frequency without improving
a healthy-behaviour metric does not ship.

## Limits of this version

- Everything but the on-chain margin budget is enforced by this app, in this browser: limits, the pause and the
  streak do not follow the trader to another device, another app or the SDK. The desk says so where it matters.
- The daily figures are per account: a trader using both their wallet and a one-tap trading account has two.
- Streak weeks are recorded from what this browser has read. A trade that opened and closed while the app was not
  open for a day is counted once the review page (which reads the whole week) is opened.
- The default limits are fixed amounts sized for practice trades; scaling them to the account's value is a
  follow-up.
