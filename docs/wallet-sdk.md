# Dry Powder in a wallet

`@dry-powder/sdk` builds Dry Powder trades as call bundles that a wallet signs: the calls for an
[EIP-5792](https://eips.ethereum.org/EIPS/eip-5792) `wallet_sendCalls` batch, and a sender that falls back to one
transaction at a time when the wallet has no atomic batches. The SDK reads the chain itself; it never holds a key.
Put your builder address in the bundle as the referrer and you earn a share of your users' fees.

```bash
npm install @dry-powder/sdk viem
```

## Open, wait, close

```ts
import { DryPowder, buildCloseCalls, buildOpenCalls, fromUsd, pct, sendCalls, usd, waitForCalls } from "@dry-powder/sdk";

const dp = await DryPowder.connect(); // the live Arc Testnet deployment, read-only
const provider = window.ethereum;     // any EIP-1193 provider
const [trader] = (await provider.request({ method: "eth_requestAccounts" })) as `0x${string}`[];

const { calls, quote } = await buildOpenCalls(dp, {
  trader,
  market: "BTC-USD-TURBO",
  isLong: true,
  margin: usd(10),
  leverage: 100,
  referrer: "0xYourBuilderAddress",
});

// Show the worst case before asking for a signature.
console.log(`Most you can lose: ${fromUsd(quote.risk.maxLoss)} USDC`);
console.log(`Liquidated after a ${pct(quote.risk.liquidationMove)} move`);
console.log(quote.feeNote); // "No fee unless you win: …"

const sent = await sendCalls(provider, calls, { chainId: dp.chain.id, from: trader });
const { status, orderIds } = await waitForCalls(provider, sent);
await dp.waitForFill(orderIds[0]); // a keeper fills it at the next price, usually within seconds

const exit = await buildCloseCalls(dp, { trader, market: "BTC-USD-TURBO" });
await waitForCalls(provider, await sendCalls(provider, exit.calls, { chainId: dp.chain.id, from: trader }));
```

Each call is `{ to, data, value, label }`. `label` says what the call does ("Allow Dry Powder to use 10.20 USDC",
"Link referrer 0x…", "Long BTC-USD-TURBO at 100x with 10.00 USDC") for your own confirmation screen; `sendCalls`
does not send it.

## The bundles

### `buildOpenCalls(dp, input)` → `{ calls, quote }`

Opens a position, or adds to the one the trader holds on that side, with a keeper-filled order: the same order
`DryPowder.open()` places, built by the same code.

| Input | |
| --- | --- |
| `trader` | The account that sends the calls (an EOA, or the smart account's address) |
| `market` | `"BTC-USD-TURBO"`, `"BTC"`, `"BTC-TURBO"`, `"ETH-USD"`, … or a market id |
| `isLong`, `margin`, `leverage` | Margin in USDC (6 decimals) is the most the position can lose; leverage 1 to the market's maximum |
| `takeProfit`, `stopLoss` | Prices (18 decimals), attached when the order fills |
| `referrer` | Your builder address (see below) |
| `expiresIn` / `expiresAt` | Good-til-time: seconds from now (chain time), or a unix time |
| `slippageBps` | Worst fill from the on-chain price, default 50 |
| `limitPrice` | A resting limit order instead of a market order |
| `approve` | `"exact"` (default) or `"unlimited"` |
| `checkBalance` | Refuse when the trader holds less than the order escrows (default `true`) |

The calls, in order, each only when needed:

1. `approve(engine, amount)` on USDC, when the trader's allowance is short of what the order escrows.
2. `setReferrer(referrer)` on the engine, when a referrer is given, the trader has none yet, and it is not the trader.
3. `createLimitOrder(params)`, or `createLimitOrderUntil(params, expiresAt)` with an expiry.

What the order escrows (`quote.required`): the margin, the most the open fee can be (Standard markets: the base and
skew fee on the size, capped at 10% of margin; Turbo markets: nothing), and one keeper fee for the order and one for
each bracket. The unused fee budget comes back when the order fills; everything comes back if it is cancelled.

`quote` is `DryPowder.quote()`'s, for this trader: `risk.maxLoss`, `risk.liquidationMove`,
`risk.stopPastLiquidation`, `risk.maxProfit`, `openFee`, `required`, `feeNote`. When the bundle sets the referrer
the quote is already discounted (`quote.referred`), since the referrer is set before the order fills.

### `buildCloseCalls(dp, input)` → `{ calls, position, market, viaKeeper, size, worstPrice }`

Closes a position, or part of it (`size` in USDC notional, or `fraction` 0..1). By default a keeper Close order,
which fills at the next price whenever the wallet sends it; it costs one keeper fee, approved first when the
allowance is short and the order is new (moving an existing close order is free). `direct: true` closes in the same
transaction at the on-chain price instead: Standard markets at 100x and below only, and only while that price is
fresh, so a wallet that waits for its user may see it revert `OraclePriceStale`. A settled dated market closes at its
settlement price.

### `buildCancelCalls(dp, input)` → `{ calls, orders }`

One `cancelOrder` per order, each refunding its escrow: the ids in `orderIds`, or every resting order of the trader
(in `market`, if given). Ids that are not the trader's resting orders are refused.

## Sending

`sendCalls(provider, calls, { chainId, from?, sequential? })` asks `wallet_getCapabilities` first:

- **Atomic batches** (`atomic` is `supported` or `ready` for the chain, or EIP-5792 v1's `atomicBatch`): one
  `wallet_sendCalls` request with `atomicRequired: true`. The user confirms once and every call lands in one
  transaction, or none does. A wallet that answers only to v1 requests gets one.
- **Otherwise**: one `eth_sendTransaction` per call, each mined before the next is sent (the order needs its
  approval on-chain to be estimated), after switching the wallet to `chainId`. The user confirms each call. If one
  reverts, the rest are not sent.

`sequential: true` forces the second path. `sendCalls` resolves once everything is submitted;
`waitForCalls(provider, sent)` resolves once it is mined, with `status` (`"success"` or `"reverted"`), the receipts,
and `orderIds`: the orders the calls created or moved, read only from events of the contracts the calls went to.
Pass one to `dp.waitForFill(id)` to wait for the keeper.

The trader is whoever sends the calls. For a smart account that is the account's address, which is what the engine
records as the trader and the referral.

## Builder fees

Put your address in `referrer`. The bundle links it as the trader's referrer when they have none, and from then on,
for every trade they make anywhere:

- the trader pays **5% less** on every fee (open and close fees; the house's share of a winning Turbo close);
- you earn **10% of every fee they pay**, credited on the engine (`ReferralFeePaid`).

A referrer is set once per trader and never changes, and nobody can refer themselves. Check your standing with
`dp.referral(yourAddress)` (`claimable`) and collect it with `claim()` from a client that signs as your address
(`DryPowder.connect({ account })`), or with **Collect** in the app's Portfolio. Keeper execution fees go to the keeper
that fills the order, not to the referrer.

The same referral is what the [trade widget](widget.md) uses.

## Errors

Everything is checked before the user is asked to sign, and comes out as a `DryPowderError` with a `code`:

| Code | Meaning |
| --- | --- |
| `ERC20InsufficientBalance` | The trader holds less USDC than the order escrows (`checkBalance: false` to skip) |
| `STOP_PAST_LIQUIDATION` | The stop-loss sits past the liquidation price: liquidation would come first |
| `PositionExists` | The trader holds the other side of this market: close it first |
| `LeverageOutOfRange`, `MarginTooLow`, `MarketDisabled`, `UNKNOWN_MARKET` | The trade itself is outside the market's rules |
| `OrdersOnly`, `HighLeverageNeedsOrder` | `direct: true` on a Turbo market or above 100x: those close through keeper orders |
| `PositionNotFound`, `OrderNotFound` | Nothing to close, or an order that is not the trader's |
| `InvalidParam` | An address that is not one |
| `REVERTED` | A call of a one-at-a-time send reverted (its hash is in the message) |
| `CALLS_FAILED` | The wallet gave up on the batch (EIP-5792 status 400) or returned no id |
| `WRONG_CHAIN`, `NO_ACCOUNT`, `TIMEOUT`, `BAD_ARGUMENTS` | The wallet is elsewhere or not connected, nothing was mined in time, or no calls |

A wallet's own errors (the user rejected, code 4001) pass through unchanged.
