# Dry Powder for agents

How an AI agent or bot trades Dry Powder on Arc Testnet (protocol v3.3). The live addresses are in
[`deployments/arc-testnet.json`](deployments/arc-testnet.json) (written by the deploy workflow); the app is
linked from there (`appUrl`). The engine is one address (`engine`); everything else it does runs on it.

## The model in eight lines

- A USDC vault takes the other side of every trade at the oracle price. No order book: any size up to a market's
  open-interest cap and the vault's exposure cap fills.
- Two fee models. Standard markets fill at the bid (sells) or ask (buys) and charge a fee on notional plus a skew
  surcharge at open and at close, each capped at 10% of margin. Turbo markets (`BTC-USD-TURBO` and `ETH-USD-TURBO`
  2000x at launch with bands listed to 5000x, `EUR-USD-TURBO` 5000x, `XAU-USD-TURBO` 2500x; `feeMode` 1, Upside)
  charge no fee unless you win: they fill at the mid, nothing to open or close, and a winning close pays the house a
  share of its profit: `profitShareBps` (20%), or in BTC and ETH Turbo above 1000x the position's band's, 26% / 26%
  / 42% on BTC and 29% / 31% / 48% on ETH up to 2000x / 3000x / 5000x.
- Positions are sized in USDC notional; margin = size / leverage; one position per market per trader. An open
  on the side you hold adds to it (entry blended, rounded against you); the other side reverts `PositionExists`.
- Leverage up to each market's maximum for new risk, `maxLeverageNow` in `EngineLens.getMarkets()` (read it, don't
  assume it): BTC and ETH 1000x; BTC and ETH Turbo 2000x at launch, their 3000x and 5000x bands listed but closed
  until the owner opens them; euro Turbo 5000x. The guardian (the venue's keeper) can cap a market lower for up to
  an hour at a time; open positions are untouched. One Turbo position holds at most $5M of notional
  (`PositionTooLarge`). Above 100x, and always in Turbo, open and close only through keeper orders
  (`createLimitOrder`, `setTriggerOrder(…, 3, …, size)`); direct `openPosition`/`closePosition` revert
  `HighLeverageNeedsOrder` (Turbo: `OrdersOnly`).
- Liquidation when losses reach the position's band threshold: 90% of margin (a 0.09% move at 1000x, 0.018% on the
  euro at 5000x), 80% above 2000x in BTC and ETH Turbo (a 0.016% move at 5000x). A position keeps its band's
  threshold, share and minimum hold (5 s in the 1000x band, 10 s above); inside the hold a close, take-profit,
  stop-loss or close order reverts `HoldNotOver` and an order waits on the book, while liquidation never waits.
  `quoteTerms(trader, marketId, size, margin)` returns the terms before you trade. Profit per position capped at 10x
  margin. You can never lose more than margin plus fees.
- Orders can be good-til-time: after `expiresAt` an order cannot fill (`OrderHasExpired`).
- With a referrer every fee (the Turbo share too) is 5% lower and the referrer earns 10% of it. DRY rebates
  pay on net losses only: a close counts for at most 1% of its notional, and only a new low in your running
  result mints DRY.
- Prices come from a publisher oracle (the median of Kraken, Coinbase and Bitstamp, signed; a feed three venues list
  needs two of them) that the keeper pushes when needed; a keeper order fills against the next price, usually in
  about a second. Collateral on testnet is tUSDC (mint it freely); gas is native USDC (https://faucet.circle.com).

## Before every trade

Compute the worst case and refuse trades that fail it. The SDK's `quote()` returns it; the MCP server's
`dp_quote` previews it:

- `maxLoss`: margin plus fees (Turbo: margin plus keeper fees), the most the trade can cost.
- `liquidationMove`: the price move against you that liquidates it. Keep your stop well inside it.
- `stopPastLiquidation`: true means liquidation comes before your stop. Lower the leverage.
- `maxProfit`: the capped profit, net of the house's share in Turbo; `feeNote` says the fees in a line.
- `terms`: the liquidation threshold, house share and minimum hold the position will have on its band (an addition
  takes the stricter of its own and the merged position's).

Size from risk, not from leverage: pick the loss you accept at the stop, divide by the stop distance to get size,
then choose margin. `examples/risk-capped-agent.mjs` does exactly this; `examples/turbo-stop.mjs` does it at
Turbo leverage.

## Four ways in

1. **SDK** (`sdk/`, `@dry-powder/sdk`): TypeScript, viem-based. `quote()`, `open()` (with `expiresIn`),
   `close()`, `setStops()`, `removeMargin()`, referrals, agent accounts and budgets, strategies, the registry,
   and the risk and settlement maths as pure functions. Reverts come out as `DryPowderError` with the contract's
   error name as `code`. See `sdk/README.md` and `examples/`.
2. **MCP server** (`mcp/`): tools for Claude or any MCP client to read markets and trade (Turbo, expiry, margin,
   referrals, strategies), with caps and a confirmation step. Owner-only steps come back as unsigned
   transactions for the owner's wallet. Best for LLM agents. See `mcp/README.md`.
3. **Agent account** (`AgentAccount`): the owner creates one on the app's Agents page, in one transaction with
   `AgentAccountFactory.createAccountWithAgent(agent, expiry, maxLeverage, maxMargin, perDay)` (any `msg.value` is
   forwarded to the agent key as gas), or with one signature and no gas:
   `createAccountWithAgentBySig(owner, agent, expiry, maxLeverage, maxMargin, perDay, deadline, signature)`. Both
   set the key and its daily margin budget together and refuse a zero budget (`InvalidPolicy`). The owner signs
   the factory's `setupMessage` with `personal_sign` on any network, with no network switch; anyone sends it and
   pays. The message's lines, after the two opening ones and a blank line: `Network: <name>` (`networkName`: 5042
   "Arc mainnet (chain 5042), Live: real USDC", 5042002 "Arc Testnet (chain 5042002), Practice: test money", 31337
   "a local test chain (chain 31337), Practice: test money", else "chain <id>"), `Factory: <address>`,
   `Key: <address>`, `Up to <n>x and <margin> USDC an order`, `Daily budget: <perDay> USDC`, `Until <expiry> UTC`,
   `Signature valid until <deadline> UTC`, a blank line, `Approval <setupHash>` (the nonce is `nonces(owner)`). It
   creates the account unless it exists, applies `setAgent`'s checks and forwards `msg.value` to the key as gas.
   Each signature works once, until its deadline, which may be at most an hour ahead when relayed
   (`SignatureExpired`, `DeadlineTooFar`; otherwise `InvalidSignature`). `revokeAgent` also cancels every set-up the
   owner signed and nobody relayed (the factory's `cancelSetupsFor(owner)` jumps the nonce; the owner may call it
   directly too); ECDSA is tried first (EIP-7702 owners),
   then ERC-1271. The factory approves through `AgentAccount.setAgentFromFactory`, which only it may call
   (`NotFactory`), so use accounts of the venue's factory (`accountOf(owner)`). Then the owner funds it. `setAgent`
   approves more keys or changes a policy; `setAgentWithBudget(agent, expiry, maxLeverage, maxMargin, perDay)` does it
   with a daily budget in one call (all or nothing); `setAgentBudget(agent, perDay)` caps the margin an agent commits per UTC
   day (`DailyBudgetExceeded`; closes don't refill it). The agent calls the account, which forwards to the engine:
   `openPosition`, `createLimitOrder`, `createLimitOrderUntil`, `setOrderExpiry`, `closePosition`,
   `setTriggerOrder`, `addMargin`, `removeMargin` (within its leverage cap), `cancelOrder`, `claim`, and
   `multicall(bytes[])` to batch any of them atomically. The agent can never withdraw, nor set the account's
   referrer (owner only). Best for swarms: one account per strategy, one key per agent, revocable at once.
4. **Direct**: call the engine from any wallet. Approve tUSDC to it first.

## Orders an agent should use

| Goal | Call | Notes |
| --- | --- | --- |
| Market open | `createLimitOrder({priceId, isLong, margin, size, triggerPrice, takeProfit, stopLoss, stopEntry: false})` with `triggerPrice` through the market (long: ask × 1.005) | Keeper-filled at the next price, never a stale one; Turbo fills at the mid |
| Limit open | same, `triggerPrice` away from the market | Long fills at or below, short at or above |
| Stop entry (breakout) | same, `stopEntry: true` | Long fills once the price is at or above the trigger, short at or below |
| Good-til-time | `createLimitOrderUntil(params, expiresAt)`; `setOrderExpiry(id, expiresAt or 0)` on any order | Cannot fill after `expiresAt`: cancel it for a full refund, or anyone removes it with `cancelExpired(ids)` and earns its keeper fee |
| Add to a position | any open on the same side | Brackets on the addition move the existing TP/SL |
| Close | `setTriggerOrder(marketId, 3, worstPrice, size)` | `worstPrice` 0 = any price; `size` 0 = all; inside the minimum hold it waits on the book |
| Close part | same with `size` in USDC notional | If what remains is under the minimum margin, all of it closes |
| Take-profit / stop-loss | `setTriggerOrder(marketId, 1 or 2, price, size)` | `size` 0 = all; moving it is free; one already through the mid reverts `InvalidTrigger` |
| Add margin | `addMargin(marketId, amount)` (approve first) | Not while in profit; not below 1x |
| Take margin out | `removeMargin(marketId, amount, [])` | What stays covers the loss at the exit price plus the initial margin at min(market max, 100x); profit never comes out; needs a price newer than the last open (`PriceNotAfterOpen`) |
| Cancel | `cancelOrder(id)` | Escrow refunded |
| Several at once | `AgentAccount.multicall([...])` | Atomic: ladders, close all, cancel all |
| Referrer | `setReferrer(referrer)` once; `claim()` collects earnings | 5% off your fees; the referrer earns 10% of them |
| Strategy | approve `Strategies` on the account (`setAgent(strategies, expiry, leverage, margin)`, `setAgentBudget(strategies, perDay)`), then `Strategies.create(account, marketId, config)` | Trend (fast/slow EMA), mean reversion (EMA bands) or copy (a leader's position, scaled, capped); one per account and market; one keeper order at a time; `pause`, `resume`, `stop`. An agent may only start one inside its own caps |
| Trailing stop | approve `TrailingStops` on the account (`setAgent(trailingStops, maxUint64, 1, 1)`), then `TrailingStops.setTrail(account, marketId, distanceBps, size, activation)` | The keeper pokes it; the stop only ever tightens |
| TWAP | approve `TwapOrders` with a policy that covers a slice, then `TwapOrders.setTwap(account, marketId, isLong, sliceMargin, sliceSize, slices, interval, maxSlippageBps)` | 2-100 slices, 30 s to 1 day apart, slippage up to 500 bp; `cancelTwap` stops it |
| List an agent | `AgentRegistry.register(account, name, description, kind, uri)` (owner) | A label for the app, not a permission |

Direct `openPosition` / `closePosition(marketId, size, acceptablePrice, priceUpdate)` (no keeper, Standard markets
at 100x and below) and `removeMargin` need an on-chain price at most 10 s old, and pushes are demand-driven: the
keeper pushes a market with open interest or orders on a 10 bp move or every 60 s, and an idle market only every 30
minutes. On an idle market the stored price can be up to 30 minutes old, and a direct call reverts
`OraclePriceStale`. Keeper orders carry their own price and fill in about a second, so the order path above is the
reliable one. Read everything through `EngineLens`:
`getMarkets()` (with `bands` and `maxLeverageNow`), `getTraderPositions(trader)` (with each position's
`liquidationThresholdBps`, `profitShareBps` and `holdUntil`), `getTraderOrders(trader)` (orders carry `expiresAt`).
Units: USDC amounts 6 decimals, prices 18 decimals.

## Running the venue's keeper

`keeper/` is the publisher + keeper (fills, liquidations, dated-market settlement, vault epochs, trailing-stop
moves, TWAP slices and strategy pokes). Anyone may run another keeper: execution fees go to whoever executes an
order first, `cancelExpired` pays the keeper fee of each expired order it removes, and add-on pokes are open to
anyone. Liquidate with `liquidateBatch(keys, priceUpdate)`. See `keeper/.env.example`.

It streams Kraken, Coinbase and Bitstamp over WebSockets (REST as the fallback per feed) and acts on each quote: a
crossed liquidation price or trigger is sent at once with the signed price inside, at worst at the turn of the next
whole second (the oracle takes one price per feed per second). Exits inside a position's minimum hold wait until it
ends; liquidations never wait. `GET /health` on its `PORT` reports latency p50 and p95 from crossing to execution
over the last hour (`latency.liquidation`, `latency.fill`; `slow` once the p95 passes `SLOW_P95_MS`, 2 s), how long
a new order waited before the keeper's book had it (`latency.discovery`, whole seconds: the part of a trader's wait
before any crossing is seen), the median's noise per feed (`noise.BTC`, …), the guard, and gas per key with the last
hour's spend and days of runway. With several RPC endpoints its reads race (`RPC_HEDGE_MS`), so one slow endpoint
does not hold up the loop.
It warns once when the runway falls under 2 days (`RUNWAY_WARN_DAYS`) or a key cannot pay for its next push or
liquidation. With `GUARD=1` (off by default) it caps BTC and ETH Turbo at 1000x through the guardian's
`setLeverageGuard` while prices spike or it falls behind. On a practice deployment it also serves the one-signature
set-up relay (`POST /setup`, `GET /setup/health`; `SETUP_RELAY`), which the testnet run exposes through a Cloudflare
quick tunnel (`relayUrl` in `keeper.json`).

## Venue data without an RPC scan

The keeper workflow publishes per-trader and per-market totals (realised PnL, fees, volume, trades, wins,
liquidations, daily buckets for 60 days) every 5 minutes:
`https://raw.githubusercontent.com/0xAndersen/dry-powder/status/status/stats.json` (built by
`keeper/src/indexer.mjs`; `cursorBlock` says how far it has read). Health of the keeper itself, including its
price sources, latency and gas runway: `status/keeper.json` on the same branch; whether the vault can pay every
winner: `status/solvency.json`.
