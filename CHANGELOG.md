# Changelog

## App, 14 November 2026: the design review's open items

- Chart: the oracle's median as a blue line over the Kraken candles, on the markets the depth view has books for
  (BTC, ETH, SOL, gold, the euro, Turbo and dated included, until a dated market settles). The browser takes it once
  a second from the public tickers of the venues the keeper prices each from (gold: Coinbase and Kraken; the euro:
  Kraken and Bitstamp; the rest all three), by the keeper's rules (two of three within 50 bp; a lone venue of two only
  within 25 bp of the last price two agreed on), and draws one point per candle since the page opened, so the
  candles keep their spacing. Bitstamp counts at its last trade: its socket has no bid and ask without the book. The
  caption says what the line is and how orders fill against it; with the exchanges out of reach the line and that
  sentence do not show. Light on phones: ticker channels only, no render per second, sockets closed while the page
  is in the background. The caption also names each market's own venues rather than always three.
- Depth view on phones (under 640 px): the venues and our-markets tables are two-line rows, the name and its key
  figure, then the other figures labelled; nothing scrolls sideways but the perps table.
- Toasts: a lane kept for them over the header bar at every width (the whole bar on phones, its left end on tablets
  and the desktop terminal, over Simple's own header), so a toast never covers the ticket, the positions table or an
  order book, wherever the page is scrolled. One shows at a time, the most serious first; the rest wait under it
  (+N) and take its place when it goes, so nothing moves. Focusing one or opening it to read in full pauses it.
  Before, they sat bottom left, over the positions table at every width and the depth view's order book.

## App and keeper, 12 November 2026: the design review applied

- Keeper: with several RPC endpoints, reads race (`keeper/src/rpc.mjs`): the endpoint that answered first last time
  goes first, the next is asked too after `RPC_HEDGE_MS` (1 s) or at once if one fails, and the first answer wins.
  A slow public endpoint used to stall the fast loop, and order discovery with it, for 8 to 21 s. Sends still go to
  one endpoint at a time. A new keeper run now starts as soon as the old run's Run step has ended (checked every
  second) rather than when the whole old run completes.
- Prices: the stale-price warning ("Waiting for the next price") shows only when the exchanges' tape has not moved
  for 30 s, a closed market or a stuck feed. A market nobody has traded lately reads "Live from the exchanges: fills
  at the next price"; its old stored price no longer greys the price, tags the market or marks a position's value
  as indicative.
- Positions table (and its phone cards): Close half, Stop to entry beside the stop-loss, the ticket's presets in
  the take-profit and stop editor (% of margin), and the room to liquidation in typical one-minute moves of the
  market, from the keeper's last hour of prices. With a position open, the market header shows your liquidation,
  its distance and that room beside the market's own numbers.
- Simple: every leverage chip shows the move that ends the trade before it is tapped (2x −45% to 1000x −0.09%).
- Copy: "Practice" for the practice badge; a Turbo win "pays a 20% share of its profit" (no more "the house
  keeps"); the profit cap says it is a cap; the minimum hold reads "Exits wait 10 seconds after it opens; liquidation
  never waits"; every engine and prize error the app can meet has a plain sentence.
- Design system: `--text-ui` (13 px), `--text-lead` (15 px), `--radius-sheet` and `--color-venue-*` tokens replace
  236 arbitrary sizes, radii and inline venue colours.

## App, 12 November 2026

- Practice money is one signature for any signed-in wallet without a trading account: the trade sheet, Simple's
  opening section and the Funds sheet offer "Sign once for 10,000 practice tUSDC" (the sign-to-trade relay opens the
  account with the money in it) instead of a wallet mint that needed gas. Minting to the wallet stays in the Funds
  sheet as the smaller option.
- The app reads Arc Testnet through dRPC and Blockdaemon first and Arc's own endpoint last. Arc's endpoint and
  QuickNode's rate-limit by address, the app's polling used up a browser's allowance, and MetaMask, which sends
  through Arc's endpoint, then failed to estimate gas ("rate limit exceeded", shown as a contract rejection).
- A rate-limited RPC now reads "The network is limiting requests from this connection. Wait a few seconds and try
  again." instead of "The contract rejected the transaction".
- Take-profit and stop-loss in the order ticket sit behind one switch: off, the ticket is size, leverage and the
  trade; on, both fields show with one-click presets (take-profit at +25% / +50% / +100% / +200% of margin, stop at
  −10% / −25% / −50% / −75%). The switch is remembered, risk-based sizing keeps it on (it sizes from the stop), and a
  price picked on the chart turns it on. A take-profit inside a market order's slippage bound no longer reverts
  `InvalidTrigger` at high leverage: the order's limit is pulled just inside the target.
- Simple mode's trade sheet has both exits: the stop-loss stays on by default (at −25% / −50% / −75% of what you put
  in), and a take-profit can be switched on at +50% / +100% / +200%. Both go out with the order.
- Market depth (`/depth/`, "Order books" in the terminal's market header): the live order books and trades of
  Coinbase, Kraken and Bitstamp, the exchanges the oracle takes its median from, merged into one ladder with each
  venue's share; spread, a typical minute's move, book tilt, taker flow, Hyperliquid's funding and premium; and, for
  the trade being planned, the liquidation distance at a chosen leverage and the odds the market covers it within a
  minute. With a position open on the market it shows the position's entry, stop, take-profit and liquidation on the
  ladder and the chart, the room left in basis points and in typical minutes, and Close, Close half and Stop to
  entry. Watching another account shows the same levels read-only. Straight from the exchanges' public feeds in the
  browser; nothing on the venue's side.

## v3.3 (deployed to Arc Testnet on 12 November 2026)

**Turbo leverage priced by band: BTC and ETH Turbo open at 2000x, listed to 5000x.** (Contracts; a new deployment.)
- Leverage bands per market (`setLeverageBands`, up to six). A position takes the liquidation threshold, house share
  and minimum hold of the band its leverage falls in when it opens, and keeps them: an addition takes the merged
  position's band and a margin removal the higher leverage's, each keeping the stricter of every term (the threshold
  only falls, the share and the hold only rise). A market without bands works as before.
- BTC and ETH Turbo bands up to 1000x / 2000x / 3000x / 5000x: liquidation at a loss of 90% / 90% / 80% / 80% of
  margin (a 0.016% move at 5000x), the house keeps 20% / 26% / 26% / 42% of a win on BTC and 20% / 29% / 31% / 48%
  on ETH, and a position is held 5 / 10 / 10 / 10 s. EUR Turbo (5000x) and gold Turbo (2500x) have one band each,
  on the v3.2 terms: 90%, 20%, no hold.
- At launch BTC and ETH Turbo open at 2000x, with the 3000x and 5000x bands listed but closed. One owner call per
  market opens them, `setMarket(id, true, 5000, 1e15, 1e15)` (`setMarket(..., 2000, ...)` closes them again), sent
  only once the live keeper's `/health` shows `latency.liquidation.p95Ms` at most 500 and the median's noise
  estimate for BTC and ETH at most 0.5 bp (the larger of `etaAcBp` and `etaSigBp` under `noise`; `sd1sBp` is the
  plain 1 s move), and the guard has armed and cleared on testnet (SECURITY.md).
- The hold (`HoldNotOver`): closes, take-profits, stop-losses and close orders wait for it, in block time, and an
  order stays on the book until it is over. Liquidation and settlement never wait. An increase, a top-up
  (`addMargin`) and a margin removal into a longer hold restart it.
- `PositionTooLarge`: at most $5M of notional in one position on every Turbo market (`setMaxPositionSize`).
- A guardian, the keeper's address at deploy (`setGuardian`): `setLeverageGuard(marketId, maxLeverage, duration)`
  caps opens and increases below the market's maximum for at most an hour (`duration` up to 3,600 s), and
  `clearLeverageGuard(marketId)` lifts the cap. It can only lower leverage; the owner can do both and can always
  clear it.
- `MAX_LEVERAGE` is 10,000 (5,000 in v3.2). New views: `getLeverageBands`, `guardian` and
  `quoteTerms(trader, marketId, size, margin)`.
- Gas: a banded Turbo open fill costs about 547k (521k in v3.2) and a close order about 17k less; a round trip
  about 6k more than the same market without bands.
- **Breaking:** the `Market`, `Position`, `PositionView` and `MarketView` ABIs changed. `Market` gains `bandCount`,
  `guardLeverage`, `guardUntil` and `maxPositionSize`; `Position` gains `liquidationThresholdBps`, `profitShareBps`
  and `minHold`; the lens's `MarketView` gains `bands` and `maxLeverageNow`, and `PositionView` gains
  `liquidationThresholdBps`, `profitShareBps` and `holdUntil`. Tests: 531 Foundry; keeper 155, frontend 141, SDK 61,
  MCP 20.

**One signature to start trading.** (Contracts in the same deployment; the app and a relay.)
- The factory's `createAccountWithAgentBySig(owner, agent, expiry, maxLeverage, maxMargin, deadline, signature)`:
  the owner signs one `personal_sign` message on any network (no gas, no network switch) and anyone sends it,
  paying the gas. It creates the account unless it exists, approves the key with `setAgent`'s checks and forwards
  `msg.value` to the key as gas. The message (`setupMessage`) names the key, its leverage and margin caps and its
  expiry, then ends with `setupHash`, which binds them with the chain, the factory, the owner's nonce (`nonces`) and
  a deadline. Each signature works once, until its deadline (`SignatureExpired`; anything else is
  `InvalidSignature`). ECDSA is tried first (owners with an EIP-7702 delegation), then ERC-1271.
  `AgentAccount.setAgentFromFactory` is the factory-only hook (`NotFactory`).
- The set-up relay, `keeper/src/setup-relay.mjs` (`POST /setup`, `GET /setup/health`), on the keeper's port. On
  testnet a Cloudflare quick tunnel from the keeper run reaches it (`relayUrl` in `status/keeper.json`), as a
  testnet convenience only; `ops/setup-relay` runs the same handler on a real host. Limits: 5 set-ups an hour per
  IP, 3 a day per wallet, and a gas budget of 2 native USDC an hour and 20 a day, each per keeper run (about four
  runs a day). A practice account gets 10,000 practice dollars once, and a new key 0.03 native USDC of gas
  (`AGENT_GAS`; the keeper's gas sponsor tops up keys whose account holds collateral).
- Five clicks from landing to a filled practice trade with MetaMask: *Start practicing*, *Connect a browser wallet*,
  *Sign once to start*, *Up* on a market, then the trade button. One `eth_requestAccounts` and one `personal_sign`;
  no transaction and no network switch. Without a wallet it is three clicks and no prompt. Without a healthy relay
  the app keeps the one-transaction set-up.

**The keeper acts on each quote.** (Keeper.)
- Kraken, Coinbase and Bitstamp stream over WebSockets, with a REST fallback per feed.
- Every quote is checked against the book: a crossed liquidation price or trigger goes out at once as
  `liquidateBatch` or `executeOrder` with the signed price inside (about 60 ms to the receipt on a local chain, 0.35
  to 0.75 s projected on Arc). The oracle takes one price per feed per second, so the worst case is the turn of the
  next whole second.
- Reader pushes follow demand: markets with open interest or orders on a 10 bp move or every 60 s, idle markets
  every 30 minutes; fills and liquidations carry their own price. (Pushing every market on every 5 bp move cost the
  testnet publisher about 70 USDC of gas a day.)
- `/health` reports gas per key, the last hour's spend and days of runway; latency p50 and p95 from crossing to
  execution over the last hour (`slow` past 2 s); the median's noise per feed. It warns when the runway falls under
  2 days or a key cannot pay for its next push or liquidation.
- A feed three venues list needs two of them; a lone venue counts only within 25 bp of the last price two agreed on.
- The volatility guard (`GUARD=1`, off by default) caps new opens on BTC and ETH Turbo at 1000x through
  `setLeverageGuard` while prices spike or the keeper falls behind, re-arms before the hour lapses and clears after
  a 60 s cool-down.
- Closes, take-profits and stop-losses inside a position's minimum hold wait until it ends; liquidations never wait.
- Gas top-ups: on testnet the funder tops a role key up 1 USDC at a time once it is under 0.25 USDC, and sends what
  it can spare when it is short itself.
- On testnet it runs around the clock: each run lasts about 5 h 40 min and hands over to its successor.

**In the app.**
- Card payments in the funds sheet's Card tab: Arc Onramp Kit or Transak through `ops/onramp-session`, or Ramp to
  Base and then CCTP; a practice deposit on test deployments. Arrival is judged by the balance on chain
  (`docs/card-payments.md`).
- A public `/solvency` page and `status/solvency.json`, every 5 minutes: whether the vault can pay every winner
  (`docs/solvency.md`).
- An embeddable trade widget (`widget.js`, `/embed`) that earns builder fees, and wallet call bundles in the SDK
  (EIP-5792, `sdk/src/wallet.ts`); `docs/widget.md`, `docs/wallet-sdk.md`.
- Clickjacking: the full app refuses other sites' frames. In the widget, a trade no wallet window follows (instant
  trading, the passkey wallet) needs a second click on a confirm that arms after 800 ms and a pointer movement, and
  never while IntersectionObserver v2 says it is covered; browsers without IntersectionObserver v2 get a link that
  places the trade in the app's own tab.
- The retention layer: Risk Desk (limits on by default for new Simple traders; tighten at once, loosen after 24
  hours), session checks, a weekly review (Your week), a process streak (weekly, forgiving, never for volume or
  P&L), a Today card with FOMC, CPI and payrolls, and a notification budget (`docs/retention.md`).
- Practice and Live: a Practice | Live toggle in both headers, Practice by default. Live stays locked until a live
  deployment is configured (both go in one `config.json`); the first switch asks for confirmation and offers loss
  limits. A "Practice dollars" mark sits wherever practice money shows. In Live only, leverage above 1000x opens 24
  hours after three scenario questions.
- A first visit lands in Simple with no chooser. The first trade on a network starts at 2x with "stop at half" on,
  the trade sheet leads with the most you can lose, and after a loss the next step offered is a review of the trade.
- Turbo trades are quoted on their band's terms, and the vault cap is checked the way the engine checks it.

**For builders.** The SDK and the MCP server quote on the band's terms (`market.bands`, `maxLeverageNow`,
`maxPositionSize`, `position.terms`, `holdUntil`), and the SDK builds the set-up message (`agentSetupMessage`,
`agentSetupHash`), tested with the app's copy against vectors the contract generates.

**The security review.** An independent review of the release found two high, four medium and three low issues and
three notes; SECURITY.md lists each with its status.
- The keeper's volatility guard called functions the engine does not have (HIGH-1): it now sends `setLeverageGuard`
  with a duration and `clearLeverageGuard`, checked against the engine's ABI and armed and cleared end to end.
- The top bands' edge was thin (HIGH-2): the 1000x band holds a position 5 s, and the 3000x and 5000x bands stay
  closed at launch behind measured gates; `BandFarm.t.sol` runs the farm in every band.
- The onramp session server reads the client IP from the right of `X-Forwarded-For` (MEDIUM-3); framed widget
  trades in browsers without IntersectionObserver v2 go to the app's own tab (MEDIUM-4); the median no longer falls
  back to one venue (MEDIUM-5); the set-up message names the key and its limits (MEDIUM-6); a margin removal into a
  longer hold restarts it (L-8). Stuck-transaction replacement in the keeper is open (L-9).

**Deploy.** The v3.3 broadcast is about 42.5M gas, about 0.94 USDC at Arc's 20 gwei base fee and a 2 gwei tip, so
the Forge workflow now offers at most 26 gwei (40 before) and asks the deployer for 1.3 USDC of gas (2 before).

## v3.2 (2026-10-25)

**Turbo markets: up to 5000x, no fee unless you win.** (Contracts; a new deployment.)
- A fee mode per market. Upside (Turbo) markets charge nothing to open or close and keep `profitShareBps` (20%) of
  a winning close's profit, rounded up; they fill both ways at the oracle mid and take keeper orders only
  (`OrdersOnly`), so every fill uses a price published after the order. The mode can change only while a market
  has no open interest. Launch set: EUR Turbo to 5000x, gold Turbo to 2500x, BTC and ETH Turbo to 1000x
  (`MAX_LEVERAGE` 5000). BTC and ETH stop at 1000x because of what the simulation found: at a ~3 s keeper tick the
  price runs past a 5000x liquidation by about half a margin, and a hedged pair on two accounts keeps that on its
  winning leg while the liquidated leg loses only its margin (SECURITY.md).
- The vault's risk in exposure, not notional: a side's exposure is its open interest, at most its margin times
  the profit cap. The vault cap, the withdrawal reserve and the mark use it, and the mark holds each side between
  losing its margin and winning its cap (N-03 fixed: an uncollectable loss no longer hides a winner).
- Orders that expire: `createLimitOrderUntil`, `setOrderExpiry`; an expired order cannot execute and anyone can
  remove it with `cancelExpired` for its execution fee, the rest of the escrow going back to the trader.
- `removeMargin`: margin out (never profit), keeping the position within the leverage limit and able to cover any
  loss at the exit price.
- Referrals: `setReferrer` once; 5% off every fee for the trader, 10% of each fee credited to the referrer and
  collected with `claim`. The same link is a builder code for front-ends and agents.
- DRY on net results: each close reports at most 1% of its notional, DRY is minted only on an account's new net
  low, and the rate halves as rebated losses pass 1,000,000 USDC (N-07 reduced: farming costs about eight times
  more per DRY).
- `setTriggerOrder` checks a take-profit or stop-loss against a fresh price.
- Agent accounts: a daily spending budget per key (`setAgentBudget`, `DailyBudgetExceeded`), `setReferrer`,
  `createLimitOrderUntil`, `setOrderExpiry`, `removeMargin`.
- Add-ons: `Strategies` (trend, mean-reversion and copy strategies an account approves as an agent; the keeper
  pokes them), `AgentRegistry` (a public directory of agents), `PrizeDistributor` (season prize pools paid from a
  Merkle root of results). `script/Governance.s.sol` hands the engine and oracle to a timelock with a Safe.
- **Breaking:** the engine is two contracts behind one address (`PerpEngine` forwards what it does not define to
  `PerpEngineExt` by `delegatecall`); use the union ABI (`IEngine`). `RewardToken.mintLossRebate` is replaced by
  `recordResult`. 464 tests.

**The keeper.**
- Turbo orders are checked at the mid; expired orders are swept for their fee; an executor-only mode
  (`KEEPER_MODE=executor`) lets anyone run a second keeper that fills and liquidates with no publisher key.
- Prices are pushed on any 5 bp move (15 bp before) and direct trades accept prices at most 10 s old (30 s).
- New services in `keeper/`: season prizes (`prizes.mjs`; ranking from `stats.json`, Merkle proofs, the
  `prizes.yml` workflow), an event stream for bots (`relay.mjs`; SSE and WebSocket with filters and replay) and a
  push relay (`push.mjs`; Web Push for fills, closes and liquidation warnings while the app is closed). The relays
  need an always-on host; see `ops/relay`.

**Two apps in one.**
- Simple mode: a tile per market, up or down, how much, and one sheet that says what you can win and lose and how
  far the price can go against you before you tap; cash out in one tap. Turbo has its own group.
- Advanced: Turbo pricing in the ticket (mid fills, no fee unless you win, wins shown after the house share),
  good-until orders (1 hour, 1 day, 1 week), taking margin out, referral links, a chart wall, funding and
  open-interest history, passkey sign-in, deposits from other chains with CCTP and Gateway.
- Agent Studio: build a trend, mean-reversion or copy strategy, replay it on past prices with fees, launch it with
  a budgeted key, then pause, resume or stop it; an agent directory and agent badges on the leaderboard and
  profiles.
- Season prizes on the Portfolio page; push notifications while the app is closed where a relay is configured.

**For builders.** SDK 0.4 and MCP 0.2 cover all of v3.2 (Turbo, expiry, margin out, referrals, budgets,
strategies, the registry, prizes, typed errors); new examples `turbo-stop.mjs` and `strategy-launcher.mjs`.

## v3.1 (2026-10-18)

**Manage a position, not just open and close it.** (Contracts; a new deployment.)
- Add to a position: an open on the side you already hold (direct, or a filled order) adds to it. The entry
  price comes from units, rounded against the trader; funding owed is carried over exactly; take-profit and
  stop-loss on the addition move the existing ones and refund their fee. The other side still reverts
  `PositionExists`. An addition to a position already past its profit cap reverts `ProfitCapReached`.
- Close part of a position: `closePosition(market, size, acceptablePrice, update)`. The part is settled like a
  position of its own (margin released in proportion, its own profit and fee caps, DRY rebate on a loss); the
  rest keeps its entry, funding and orders. If what would remain is under the minimum margin, everything closes.
- Sized take-profit and stop-loss: `setTriggerOrder(market, type, trigger, size)` (`size` 0 = all), so you can
  scale out in steps.
- Add margin: `addMargin(market, amount)` lowers leverage and moves liquidation away. Refused while the position
  is in profit at the last price (it would lift the profit cap) or below 1x.
- Stop-entry orders (`OrderType` 4, `LimitParams.stopEntry`): breakout entries that fill once the market reaches
  the trigger. Same escrow, cancel and bracket rules as limits.
- Agent accounts: `multicall` for atomic batches (ladders, close all, cancel all), each call checked against the
  agent's policy; `AgentAccountFactory.createAccountWithAgent` creates an account, approves its first key and
  funds the key's gas in one transaction.
- Trailing stops without an engine change: `TrailingStops`, an add-on beside the venue, moves an agent account's
  stop-loss behind the best price seen (from the engine's own price, only ever tighter) when anyone pokes it;
  optional activation price and size. The keeper pokes when a stop would move by at least 0.1%. A poke short of
  gas is refused whole (a 400k floor before each move), so estimated pokes never pass for refusals.
  `DeployAddons.s.sol` and the "Deploy add-ons" workflow deploy or replace add-ons without touching the venue.
- TWAP orders, also without an engine change: `TwapOrders` splits a size into 2 to 100 equal slices, one every
  30 s to a day, each a keeper-filled market order through the account with its own slippage bound (at most 5%).
  The account's policy for the contract caps every slice, an agent key may only start slices inside its own
  policy, a poke cannot speed a TWAP up, slices wait while the account holds the other side, and three refusals
  in a row end it. Same gas floor as trailing stops (500k per slice).
- Events `PositionIncreased`, `PositionDecreased`, `MarginAdded`.
- **Breaking:** `closePosition` and `setTriggerOrder` take a size. `liquidate(address)` and
  `liquidate(address, bytes[])` are gone (use `liquidateBatch`), as are the getters of ten owner-bound constants.
  Engine runtime 24,289 bytes, 287 under the EIP-170 limit. 399 tests, invariants extended to every new path.

**Prices you can trust, gas you don't think about.** (Keeper; live since 2026-10-18.)
- The publisher signs the median of Kraken, Coinbase and Bitstamp when they agree within 50 bp, with the widest
  agreeing spread as the band. One venue can no longer move the price; venues that disagree pause the market.
- Gas sponsorship: instant-trading keys are topped up from the operator (0.25 USDC at a time, at most 1 USDC per
  key and 25 USDC a day, only for accounts holding collateral).
- A transaction that reverts on-chain after a clean simulation (a trader's transaction landed in between) is
  replayed to name the reason, so lost races count as benign rather than as faults.
- Gas limits carry headroom (a quarter more plus 50k) everywhere a key signs: keeper, instant trading, SDK, MCP.
  A tight estimate ran out when the state moved before inclusion (an addition becoming a new position, funding
  accruing). Estimates go by address: with a local account viem estimated twice, capping the second at the
  first, which failed whenever a second passed in between.
- The indexer keeps hourly buckets per market: 24h volume, fees and trades on the Markets page.

**A trading app for phones and desks.** (Live since 2026-10-18.)
- Phone first: bottom tabs, the ticket as a sheet, positions as cards, a full-screen chart with your fills on
  the candles. Installable (PWA) with an offline shell, an update prompt and system notifications.
- Instant trading: a key in this browser trades through your agent account inside an on-chain policy; no wallet
  pop-up per order. Setup is one confirmation on v3.1 (two before).
- Order ticket: Market, Limit and Stop; "adds to your long" preview with the merged entry and liquidation price;
  scale in with a ladder of 2 to 20 equal limit orders between two prices (one transaction with instant
  trading), with the average entry and liquidation if all fill. Positions: close 25/50/75/100% or any size, add
  margin with a leverage preview, edit TP/SL inline.
- Risk: liquidation warnings at half and three quarters of the buffer, an account risk sheet with a what-if
  slider, a personal leverage cap, a daily loss limit and an optional cool-off after a liquidation (15 minutes to
  4 hours without new positions).
- Trailing stops on positions in the trading account: distance, how much it closes, an optional activation
  price; one wallet confirmation allows the contract once, then no pop-ups.
- TWAP in the ticket (Market, with instant trading): slices and the time between them, with what each slice is,
  how long it runs and the total it draws; running TWAPs in Orders with progress, the next slice and Stop. Start
  over and Cancel all stop TWAPs first. Take-profit and stop-loss edits in
  the positions table take a size (all, 75, 50 or 25%).
- Practice: "Start over" closes every position, cancels entry orders and adds test funds in one step (one
  transaction with instant trading); history and the journal stay. Challenges on the Portfolio page: a goal with
  risk rules (Steady hand: +5% in a week without a 3% drawdown; Evaluation: the prop-firm test, +10% in 30 days
  with 5% drawdown and 2.5% daily limits; Sharpshooter; Survivor), measured from trades opened after the start,
  each rule shown with its budget, a share card when passed.
- Pro: Ctrl/⌘ K command palette, favourites in the market picker, close all and cancel all (one transaction
  with instant trading), links that prefill a trade, Settings, Help and a venue Status sheet (chain, keeper,
  price sources and age per market); horizontal lines drawn on the chart (kept per market in this browser); the
  open fee by size for both sides in the ticket's details, the depth view of a venue without an order book.
- Markets page (24h change and volume, sparklines, funding, open interest, favourites); Portfolio (PnL curve, calendar,
  win rate, profit factor, drawdown) with a trade journal; weekly leaderboard seasons; trader profiles with
  Copy; follows and nicknames in Activity.
- Social: an alert (with a link to the profile) when a trader you follow opens, adds to, closes or is
  liquidated; PnL share cards, drawn in the browser as an image of a trade, an open position or a profile, to
  share, download or copy.
- A serverless indexer: the keeper workflow publishes `stats.json` (per-trader and per-market totals, daily
  buckets) to the `status` branch every 5 minutes; the app continues it with live events.

**Developers.**
- SDK: `close(market, { size | fraction })`, `setStops(..., { size })`, `addMargin`, `scale` (a ladder of limit
  orders), `closeAll`, `cancelAll`, `createAgentAccountWithAgent`, `approveAgent({ gas })`; pure helpers
  `mergedPosition`, `partialClose`, `ladderPrices`; `quote()` shows the position after an addition.
- MCP: `dp_close` takes `percent` or `sizeUsd`, `dp_set_tpsl` takes `sizeUsd`, new `dp_add_margin`, `dp_limit`
  takes `stopEntry`, and `dp_open` adds to a position held on the same side.
- [`docs/ROADMAP.md`](docs/ROADMAP.md): the hundred-item plan and where each item stands.

## v3 (2026-10-17)

**1000x, safely.**
- Markets list up to 1000x (BTC, ETH 1000x; SOL 500x; EUR, gold, the BTC future 250x; JPY, ETH-BTC 100x).
- Above 100x (`DIRECT_MAX_LEVERAGE`), positions open and close only through keeper-filled orders, which always
  fill at a price published after the order: no stale-price option against the vault. Settled dated markets
  still close directly.
- Trading fees are capped at 10% of margin per side (`MARGIN_FEE_CAP_BPS`), so a 1000x round trip costs at most
  20% of margin rather than 100%. `quoteOpenFee` takes the margin.

**Risk first.**
- The order ticket leads with a risk card: most you can lose, the move that liquidates you, loss at your stop,
  most you can make, and a four-step risk level. Margin is the default input ("the most it can lose").
- Above 100x the ticket always confirms and says how small a move liquidates.
- The account bar shows margin at risk and the nearest liquidation across all positions.
- The MCP server's previews add `liquidationMovePct`, `maxLossUsd`, `maxProfitUsd`; leverage up to 1000.

**Brand: "Reserve".** Ink, paper and one signal blue; Inter and IBM Plex Mono; a new mark. The keg and fuse are
gone, and the rebate token is now `DRY` (was `KEG`).

**Developers.**
- `sdk/`: `@dry-powder/sdk`, a TypeScript SDK (markets, worst-case quotes, orders, stops, agent accounts, pure
  risk maths).
- `examples/`: read-only quickstart, a risk-capped agent, a swarm runner.
- Forge deploy workflow: the whole venue in one broadcast, addresses committed straight away.
- Keeper: re-signs prices during long ticks (no more stale-price failures under load); faster receipt polling on
  local chains. `EngineLens.getMarkets` reports the last oracle price when there is no fresh one, as a reference
  for keeper orders. The app recognises a fill from the account state when the event log lags, and shows the
  hosted keeper's health in the header. The whole-system check now also runs the SDK at 1000x.
- RPC failover everywhere (keeper, app, MCP, SDK) across Arc's public RPCs; the old `rpc.testnet.arc.network`
  host is gone.
- LICENSE (MIT), CONTRIBUTING, issue and PR templates, dependabot.

## v2 (2026-10-14, Arc Testnet)

Agent accounts (from Project Nexus), crosses, inverted FX and dated futures, staker yield from net profit,
mark-to-market vault shares, keeper-executed market orders, the publisher oracle with Kraken prices, the MCP
server, the keeper workflow and the GitHub Pages app.

## v1 (2026-10-12)

House-vault perpetuals: ERC-4626 vault as counterparty, loss-rebate token, Pyth oracle adapter, the trading app.
