# Solvency: can the vault pay every winner?

The house vault (`HouseVault`) is the other side of every trade, so every winning trader is paid out of it. Two
things answer whether it can pay them all, and both compute the same figures:

- the app's **/solvency** page, which reads the chain every 10 seconds and needs no wallet
  (`frontend/src/components/solvency/`, arithmetic in `frontend/src/lib/solvency.ts`);
- the keeper workflow's snapshot, **`status/solvency.json`** on the repository's `status` branch, written every
  5 minutes by `keeper/src/solvency.mjs` next to `keeper.json` and `stats.json`
  (`https://raw.githubusercontent.com/0xAndersen/dry-powder/status/status/solvency.json` for Arc Testnet).

`frontend/test/solvency.test.mjs` checks that the two give the same report for the same input, and the e2e step
`frontend/e2e/steps/solvency.mjs` checks the page against direct reads and against the keeper module at the same
block.

## One block

Every figure comes from view calls made at one block: the latest when the read starts. The page says which
(`Read at block N`), and so does the file (`block`). The figures are therefore consistent with one another, and
anyone can repeat each call at that block and get the same number (see "Check it yourself" below).

Amounts are collateral micro-units (6 decimals), prices 18 decimals. The file writes them as decimal strings.

## The answer

| Figure | Source | Meaning |
| --- | --- | --- |
| Vault assets | `HouseVault.totalHouseBalance()` | The realised balance. `payoutTraderProfit` pays a winner `min(profit, totalHouseBalance)`, so this is what winners are paid from. NAV (`totalAssets()`) is lower while traders are up, and is shown under current prices. |
| Worst case, no offsets | `EngineLens.getMarkets()` (`market.longMargin`, `market.shortMargin`), `PerpEngine.maxProfitMultiple()` | A position can win at most `maxProfitMultiple` (10) times its margin, for the whole position and for each part closed. So the longs of a market can win at most 10x their margin sum, and the same for the shorts. This adds both sides of every market: every open position at its cap at once, and no loser paying in. It is a hard bound: no price path makes the vault owe more. |
| Worst case at one price, net | the same | Per market, the worse of two prices: where the longs together reach their cap, and where the shorts do (or the price falling to zero, for shorts at 10x or less, which cannot reach it). At that price the other side is marked from its units and bounded as the engine bounds it, so it loses at most its margin. The markets are summed, each at its own worst price. |
| Coverage | | Vault assets divided by each worst case, in basis points, rounded down (`coverageBps`, `netCoverageBps`). The page truncates the ratio, so 0.9999x shows as 0.99x. |

The verdict (`verdict` in the file):

- `covered`: the vault holds at least the no-offsets worst case. It can pay every winner whatever prices do.
- `covered-net`: it holds less than that, but at least the worst case at one price per market. Every position at
  its cap at once needs the longs and the shorts of a market to win together (possible only with spread-out
  entries at high leverage); at any one price per market the losing side's margin comes in and covers the rest.
- `short`: even net of the losing side, some prices would leave the vault owing more than it holds.
- `idle`: no position is open.

A payout never blocks a close: when the vault cannot pay in full it pays what it has and records the rest in
`HouseVault.totalShortfall()`, which the page shows (it should stay zero).

### Why two prices are enough

For one market, the vault's net liability at a price `P` is

```
f(P) = bound(longUnits * P / 1e36 - longOi, longMargin)  +  bound(shortOi - shortUnits * P / 1e36, shortMargin)
```

where `bound(x, m)` holds `x` between `-m` and `10 m` (`PerpEngineExt._bound`). The first term rises with `P` until
the longs reach their cap, the second falls from the shorts' cap (or their notional) as `P` rises, and each is
flat once clamped. Their sum is piecewise linear and can only turn down where one of them reaches its cap, so its
largest value is at the price where the longs reach theirs, or where the shorts reach theirs (or at `P = 0`). The
module evaluates exactly those, rounding the losing side so it loses as little as possible.
`frontend/test/solvency.test.mjs` sweeps hundreds of prices over random books and checks that no price beats it.

### What the worst case leaves out

- Within a side positions are netted and funding is ignored, as in the engine's own mark (`unrealizedTraderPnl`).
  With a single position per side the figure is exact; with many, a side's netted result can differ from the sum
  of its positions. The no-offsets figure has no such caveat.
- Markets that share a feed (BTC-USD, its Turbo and dated twins, ETH-BTC) cannot all be at their own worst price at
  once; adding them up overstates, never understates.
- Turbo markets keep `profitShareBps` (20%) of a win, and Standard markets charge a close fee. Neither is
  subtracted: the vault pays less than shown.
- A settled dated market's positions close at the settlement price, but are still counted at their cap until the
  keeper sweeps them.

## At current prices

Each market's book marked to market from its units, the way `PerpEngineExt.unrealizedTraderPnl()` does it: the
longs are worth `longUnits * price / 1e36` against `longOi`, the shorts owe `shortUnits * price / 1e36` against
`shortOi`, each side bounded between losing its margin and winning its cap. The price is the settlement price of a
settled market, otherwise the oracle's last price (`EngineLens.getMarkets()`, `price.mid`). The rows add up to the
engine's own figure; the page says when they do not (the engine skips a market whose price is too uncertain to
use, which the lens still reports).

The vault's values: realised balance (`totalHouseBalance`), marked value (`markedValue`: realised less what
traders are up, plus what they are down), NAV (`totalAssets`, the lower of the two, which prices withdrawals) and
entry value (`entryValue`, the higher, which prices deposits).

## Exposure

Per side, exposure is `min(open interest, margin x 10)`: what the side can cost the vault at most. All markets
together may hold exposure up to `totalAssets x maxOiToNavBps / 10,000` (3x NAV); an open that would pass it reverts
`VaultOiCapExceeded`. The page shows `PerpEngine.totalExposure()` against that cap, open interest per market and
side (`PerpEngine.totalOpenInterest()` for the total), the net exposure (`|long - short|` exposure, summed over
markets), and the withdrawal reserve it implies, which is `PerpEngine.reservedLiquidity()`: net exposure x 10,000 /
`maxOiToNavBps`, rounded up. Each total is checked against the sum of the markets.

## Reserved and set aside

Held by the engine for traders (never used to pay a winner):

- position margin, the sum of `longMargin + shortMargin` over markets;
- order escrow, from `EngineLens.getOrders(offset, limit)`: an open order (limit or stop-entry) holds its margin, its
  fee budget and one keeper fee for itself and for each bracket; a take-profit, stop-loss or close order holds its
  keeper fee;
- deferred payments, `PerpEngine.totalClaimable()`: payouts a token transfer refused, and referral earnings.

The engine's token balance (`USDC.balanceOf(engine)`, with `USDC = PerpEngine.usdc()`) must equal the three
together, and the page says whether it does.

In the vault: staker yield allocated and not yet claimed (`pendingStakerYield()`, not part of the vault assets),
the withdrawal reserve and what is free to withdraw (`freeLiquidity()`), and the vault's token balance against its
books (`totalHouseBalance + pendingStakerYield`). On Arc a native transfer can add to a balance, so "more than its
books" is possible and harmless; less would be a fault.

## Liveness

A winner is paid when a position closes, which needs a price. For every feed the markets price from, the page
shows when the oracle last received a price (`PerpEngine.pyth()`, then `getPriceUnsafe(feed).publishTime`) and its
age at the block, against `PerpEngine.maxPriceAge()` for direct trades (keeper orders fill at the next price
instead). It also shows the keeper's last tick from `status/keeper.json` and the keeper's own snapshot of this
page from `status/solvency.json`, when the deployment publishes them (next to its `stats.json`).

## Check it yourself

The page ends with every read as a `cast call` at its block, for example:

```sh
cast call <vault>  "totalHouseBalance()(uint256)" --block <N> --rpc-url https://rpc.testnet.arc.io
cast call <engine> "maxProfitMultiple()(uint256)" --block <N> --rpc-url https://rpc.testnet.arc.io
cast call <engine> "getMarket(bytes32)((bool,bool,uint16,uint8,uint64,uint64,bytes32,bytes32,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,int256,uint256,string))" <marketId> --block <N> --rpc-url https://rpc.testnet.arc.io
```

The engine is two contracts behind one address: `PerpEngine` forwards what it does not define to `PerpEngineExt` by
`delegatecall`. Views such as `reservedLiquidity()`, `unrealizedTraderPnl()` and `orderCount()` are answered through
the engine's address, so an explorer that knows only `PerpEngine`'s ABI does not list them; `cast` calls them like
any other. A node keeps recent state only: for an older block use an archive node.

## The snapshot file

Run it next to the keeper, on the keeper's host, every 5 minutes after the indexer (GitHub Actions no longer does):

```sh
DEPLOYMENT=../deployments/arc-testnet.json SOLVENCY_FILE=solvency.json KEEPER_HEALTH=keeper.json MAX_SECONDS=60 \
  node src/solvency.mjs          # in keeper/; npm run solvency does the same
```

It reads with limited concurrency through the indexer's RPC client (failover across Arc's public RPCs), refuses an
RPC on another chain, and writes through a temporary file only after a complete read. When a node behind a load
balancer refuses the latest block (it has not seen it yet), the whole read is made again three blocks back; the app
does the same. A run that fails or passes `MAX_SECONDS` exits non-zero and the previous file stays published. `BLOCK`
reads a given block instead of the latest.

Top-level fields (schema 1): `schema`, `chainId`, `engine`, `lens`, `vault`, `usdc`, `oracle`, `block`, `blockTime`,
`updatedAt`, `keeper` (`ok`, `lastTickAt`, `ageSeconds`, or null), `verdict`, `assets`, `maxProfitMultiple`,
`worstNoOffsets`, `worstNet`, `coverageBps`, `netCoverageBps`, `gapNoOffsets`, `gapNet`, `current`, `exposure`,
`reserved`, `liveness` (`maxPriceAge`, `paused`, `feeds`), `positionCount`, `markets` (per market: margins, caps,
both worst cases with the side and price, the mark, each side's PnL, exposure and side-cap use), and `sources`
(the contract and view behind each figure).

## What this does not show

The page proves arithmetic over on-chain state; it does not vouch for the inputs. On testnet the oracle is the
keeper's `PublisherOracle` (whoever holds the publisher key sets prices) and the collateral is a test token. The
owner can change parameters such as the profit cap and the vault cap within the bounds in `SECURITY.md`; the page
always uses the values at the block it read.
