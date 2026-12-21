# Security notes (v3.3)

Not professionally audited. v1 was reviewed adversarially by an independent reviewer; v2 was reviewed again by
the engineer who rebuilt the test-suite, who also fixed two defects found on the way; v3.3 was reviewed by an
independent agent (findings and status below). Every claim below has a test: fixes in
`contracts/test/Regressions.t.sol` (v3.3's in the suites its sections name), open issues as passing proofs-of-concept
in `contracts/test/KnownIssues.t.sol` (`forge test --match-contract "Regressions|KnownIssues" -vv`).

Custody held on every path tested, including an invariant suite: the engine holds exactly open margins plus
order escrows plus deferred payments, and the vault holds exactly its house balance plus unclaimed staker
yield. The open problems are economic.

## High leverage (v3)

1000x makes small price errors large: at 1000x a 0.09% move is the whole margin. What stops that becoming a way
to drain the vault:

- **No stale-price option.** Above `DIRECT_MAX_LEVERAGE` (100x) a position can only open or close through a
  keeper order, and a keeper order fills only at a price published after it was created (`PriceBeforeOrder`).
  A trader who sees the real price move cannot trade against the older on-chain price.
- **Bounded upside.** Profit per position is capped at 10x margin, so a 1000x position can take at most 10x its
  margin from the vault, the same bound as at 10x.
- **Open-interest caps** per market and side and as a share of vault NAV are unchanged; leverage does not change
  how much notional can be open.
- **Fees capped at 10% of margin per side**, so fees cannot exceed what the position can lose. Without the cap a
  1000x round trip at 5 bp would cost the whole margin.
- **Accepted:** at 1000x, the publisher's price noise (a few bp) decides many outcomes, and a liquidation at 90%
  leaves 10% of margin as the buffer for the keeper's delay. On testnet the publisher is trusted (below).
- Tests: `contracts/test/HighLeverage.t.sol`.

## Mainnet readiness: the vault and agent accounts (December 2026)

Findings of the contract audit (AUD-C-*) and the security review (SEC-*), fixed with one decision record each in
`docs/decisions/`.

- **LP entries and exits on a current mark (AUD-C-3, 0151).** The vault's sync ERC-4626 calls (deposit, mint,
  withdraw, redeem) work only while every market with open interest has a usable price no older than `syncMaxAge`
  (`syncOpen()`; mainnet default 0, test chains an hour through `setMarkRules`); otherwise their `max*` views
  return 0. LPs then queue (`requestDeposit`, `requestRedeem`; `cancelDeposit`, `cancelRedeem` at any time) and
  anyone calls `settle(accounts, priceUpdate)`, which pushes the price and settles requests from earlier blocks on
  prices published after them: entry at the higher of realised and marked value, exit at the lower. A redeemer
  that refuses USDC waits without blocking the batch. Tests: `VaultRequests.t.sol`, with an invariant suite on
  the queue's books.

- **Signed key set-ups are short-lived, cancellable and say where they apply (AUD-C-8, AUD-A-6, 0152).** A
  relayed set-up's deadline may be at most an hour ahead (`DeadlineTooFar`, `MAX_SETUP_WINDOW`); `revokeAgent`
  also cancels every set-up the owner signed and nobody relayed (`cancelSetupsFor(owner)` jumps the nonce by
  2^64), behind a 60k gas floor so a wallet's estimate always leaves enough, and a factory that refuses never
  blocks the revocation. The message names the network ("Arc mainnet (chain 5042), Live: real USDC" and the
  practice chains) and the factory, and shows "Signature valid until <deadline> UTC". Tests:
  `AgentAccountBySig.t.sol` (`test_audC8_*`), the shared vectors (`AgentSetupVector.t.sol`), the SDK's and the
  app's builder tests.

- **A season's prize claims stop at its allocation (AUD-C-6, 0153).** A results tree whose leaves add up to more
  than the published `allocated` could pay the excess out of other seasons' pools held by the same contract; now a
  claim past it reverts (`AllocationExceeded`) and `canClaim` says false. Test: `PrizeDistributor.t.sol`.

- **Agent accounts pass on exactly the oracle's fee (AUD-C-7, 0154).** `openPosition`, `closePosition` and
  `removeMargin` forwarded all of `msg.value` to the engine, which refunds any excess to its caller, the account,
  which cannot take native value: a call with a little too much value reverted, exits included. The account now
  forwards exactly `pyth.getUpdateFee(priceUpdate)` and returns the rest to the caller; a caller that refuses it
  still exits, and the rest stays in the account (`RefundKept`; on Arc it is USDC the owner can withdraw). Tests:
  `AgentAccount.t.sol` (`test_audC7_*`).

- **A key and its daily budget are set together (0155, 0157).** `setAgentWithBudget(agent, expiry, maxLeverage,
  maxMargin, perDay)` (owner, payable, all or nothing: the budget is written before the key is approved and paid);
  the factory's `createAccountWithAgent(…, perDay)` and `createAccountWithAgentBySig(…, perDay, deadline, sig)`
  set both atomically and refuse a zero budget, and the signed message shows `Daily budget: <perDay> USDC` (the
  type hash binds `uint128 perDay`). A key set up through the factory can therefore never trade without a daily
  cap on what it commits. Tests: `AgentAccount.t.sol`, `AgentAccountBySig.t.sol`, the vectors.

- **The LP withdrawal reserve is each market's worst case, not its netted exposure (AUD-C-4, 0159).** A losing
  side pays at most its margin, so a matched book is not riskless: a move that pays one side its capped exposure
  liquidates the other for its margin long before (at 1000x, a 1% move). The reserve is now
  max(long exposure - short margin, short exposure - long margin, 0) per market, still divided by `maxOiToNavBps`.
  A gross reserve was rejected: it lets anyone freeze withdrawals for little (M-02); the worst side locks about
  1.5 times a hedger's margin at 10x, against a loss the vault really carries. Tests: `Valuation.t.sol`,
  `HouseVault.t.sol`, `Regressions.t.sol` (M-02, updated).

## Position management (v3.1)

v3.1 lets a position change after it opens: add to it, close part of it, add margin, sized take-profit and
stop-loss, stop-entry orders. Each new path keeps the v3 guarantees:

- **The clock restarts on every addition.** An addition (and `addMargin`) sets `openedAt` to now, so the next
  close needs a price published after it, as for a new position. Without this a trader could add at a stale
  on-chain price and close at a fresh one in the same block. `addMargin` needs it too: margin can bring a
  keeper-only position under 100x, where a direct close becomes possible.
- **Rounding goes against the trader.** The merged entry price comes from units (long rounds up, short rounds
  down) so mark-to-market stays exact; the blended funding index keeps funding owed at least what it was. A part
  closed releases margin rounded down, so the rest keeps any remainder.
- **The profit cap cannot be lifted.** The cap is 10x margin, so new margin would raise it. An addition to a
  position already past its cap reverts `ProfitCapReached` (profit beyond the cap is forfeit and stays so), and
  `addMargin` is refused while the position is in profit at the last price (`PositionInProfit`).
- **Caps apply to every increment.** Leverage, the direct-trade limit and open-interest caps are checked on the
  addition as on a new position; each increment is within the market's maximum, so the merged position is too.
- **A part closes like a position of its own**: price PnL and funding on its size, its own profit and fee caps,
  the DRY rebate on a loss. If what would remain is under the minimum margin, everything closes, so no position
  is left too small to be worth liquidating. Open-interest units are released exactly.
- **One bracket per type.** Take-profit and stop-loss on an addition move the existing orders and refund the
  execution fee escrowed for them; no order or escrow is orphaned. Stop-entry orders follow the limit-order rules
  (escrow, cancel, revalidation at fill) and, like limits, do not fill through their own stop.
- **Agent accounts.** `multicall` runs each call by delegatecall with the caller's own checks and is not
  payable, so a batch cannot reuse `msg.value`. `initAgent` works once, for the factory, in the deployment
  transaction. Note the change for policies: an agent's margin cap is per call, and since positions can now be
  added to, an agent can build a position larger than the cap over several calls. Size the cap and the account's
  balance for that.
- **Removed:** `liquidate(address)` and `liquidate(address, bytes[])` (keepers use `liquidateBatch`) and the
  getters of ten owner-bound constants, to stay under the EIP-170 size limit. No check was removed.
- **Trailing stops** (`TrailingStops`, outside the engine). An account approves the contract as an agent; anyone
  may `poke`, which moves the position's stop-loss behind the best mid seen, read from the engine's own
  `getPrice`. It only ever tightens a stop (a poker picks when, never where), works only for accounts from the
  venue's factory, and its only call into an account is `setTriggerOrder(market, StopLoss, …)`: approve it with
  the smallest policy an account allows (1 micro-USDC margin cap, 1x). A refused move (approval revoked) is
  skipped without failing the batch; a move short of gas is not taken for a refusal (a floor of 400k before the
  call, and a check that the call did not run dry), so gas estimates always leave enough. Accepted: a trail only
  sees the prices it is poked at, so between pokes a spike can pass unseen (the stop then trails less tightly,
  never more). Tests: `TrailingStops.t.sol`. Deployed as an add-on (`DeployAddons.s.sol`), so it can be
  replaced without touching the venue.
- **TWAP orders** (`TwapOrders`, outside the engine). An account approves the contract as an agent with a policy
  that covers a slice; anyone may `poke`, which places the next due slice as a keeper-filled market order through
  the account (`createLimitOrderFor(starter, …)` with a trigger of the engine's ask plus the TWAP's slippage, or
  bid minus it). What bounds it: the account's own policy for the contract caps every slice; an agent key may only
  start a TWAP whose slices fit its own policy (`AgentPolicyExceeded`), and every slice is checked again against
  the starting key's policy as it is then and charged to that key's daily budget (AUD-C-1), so approving the
  contract never widens what a key can do; once the key is revoked or expires the next poke ends its TWAP
  (`StarterGone`), and a strategy it started pauses and drops its open order (`docs/decisions/0150`); a slice is due no earlier than `interval` after the last, whoever pokes; keeper fills use a
  price published after the order, so a poker picks when a due slice goes, never its price; a slice waits while
  the account holds the other side or the market has no usable price; three refusals in a row end the TWAP; a
  slice short of gas reverts the poke whole (a 500k floor). Accepted: a slice that cannot fill inside its bound
  rests as a limit at that bound until it fills or is cancelled; the owner can always cancel it or revoke the
  approval. Tests: `TwapOrders.t.sol`.
- Tests: `contracts/test/PositionManagement.t.sol` (32), `AgentAccount.t.sol`, and the invariant handler, which
  now adds, closes in part, adds margin and places sized and stop-entry orders while every invariant holds.

## Turbo markets and the rest of v3.2

v3.2 adds Turbo markets (a fee mode called Upside: no fee unless you win, up to 5000x), measures the vault's
risk in exposure rather than notional, and adds order expiry, margin removal, referrals and DRY on net results.
The engine no longer fits in one contract, so it is split in two.

- **The split engine.** `PerpEngine` holds the trading path and forwards every other call by `delegatecall` to
  `PerpEngineExt`, an immutable address checked in the constructor (its own immutables must match the engine's).
  Both inherit one storage layout from `PerpEngineBase`. The extension's functions refuse to run except through
  the engine (`NotDelegated`), so calling the extension directly does nothing. There is no upgrade path: a new
  extension means a new engine. `receive()` reverts.
- **Turbo fills only through keepers, at the mid.** An Upside market charges nothing to open or close, fills both
  ways at the oracle mid and keeps `profitShareBps` (20%) of a winning close's profit, rounded up. A direct trade
  at the mid would hand the trader half the spread and a stale-price option, so Upside markets refuse direct
  opens and closes (`OrdersOnly`): every fill is a keeper order at a price published after the order. The fee
  mode can change only while the market has no open interest, so open positions keep the deal they opened with.
  The v3.1 simulation found that a profit share without this rule loses most of its revenue to latency traders.
- **5000x is bounded by exposure, not notional.** A position can win at most `maxProfitMultiple` (10x) its margin,
  so the vault's real exposure to one side of a market is `min(open interest, side margin x 10)`. The vault cap
  (`maxOiToNavBps`, 3x NAV) applies to the sum of that exposure, and the reserve that holds LP withdrawals back is
  taken on the exposure skew. Notional per side is still capped per market (Turbo markets set it out of the way).
  A liquidation always moves the whole margin to the vault, so at 5000x the risk is on the profit side, which the
  cap and keeper-only fills bound. Accepted: at 5000x the liquidation threshold is a 0.018% move, so the
  publisher's price noise decides most outcomes; on testnet the publisher is trusted (below).
- **Turbo leverage is set by the keeper's tick.** Between two keeper ticks the price can run past a liquidation.
  The liquidated position loses only its margin; a position on the other side keeps the whole move. In Standard
  markets the spread and fees absorb this; Turbo markets have neither. The v3.2 simulation (a ~3 s keeper tick)
  found that a hedged pair on two accounts, one leg liquidated and the other closed past it, takes money from the
  vault on BTC and ETH above about 1000x: at 5000x the pair keeps about 0.12 of a margin per round on an ordinary
  day and 0.57 on a day twice as volatile, which turned the simulated month from +$700k to -$210k when 5% of
  accounts farmed it. EUR at 5000x and gold at 2500x stay a loss for the pair even on the volatile day. So the
  launch lists BTC and ETH Turbo at 1000x, where the house keeps 0.16 to 0.18 of a margin per pair (0.06 to 0.11
  on the volatile day); a one-second keeper would allow 2000x. Raising any Turbo cap needs the same check, and
  `setMarket` can lower one. Tests: one basis point past the liquidation leaves a pair +0.9 on 20 of margin at
  5000x and -2.3 at 1000x (`test_upside_hedgedPairKeepsTheOvershoot_at5000x`, `..._at1000x`). v3.3 prices this per
  band (below).
- **The mark holds each side between its margin and its capped profit** (fixes N-03). Unrealised losses beyond
  margin no longer offset winners in the vault's marked value, so an LP cannot leave ahead of a gap at an inflated
  price. Regression: `test_N03_markBoundsEachSideSoAnUncollectableLossNoLongerMasksAWinner`.
- **Order expiry.** An order may carry `expiresAt` (`createLimitOrderUntil`, `setOrderExpiry`); after it the order
  cannot execute (`OrderHasExpired`) and anyone may remove it with `cancelExpired`, earning its execution fee
  while the rest of the escrow goes back to the trader. Bracket links are cleared with it.
- **Triggers are checked against a fresh price.** `setTriggerOrder` now refuses a take-profit or stop-loss on the
  wrong side of the current mid (it used to check against nothing).
- **Margin can come out, profit cannot.** `removeMargin` leaves at least `minMargin`, keeps the position at most
  `min(market maximum, 100x)`, and requires the rest to cover any loss at the exit price plus the initial margin at
  that leverage (`InsufficientMargin`); unrealised profit never counts, and the price must be newer than the last
  open, increase or top-up. It reads the on-chain price; the 1% initial-margin buffer at 100x is far wider than how
  far a usable price can lag (10 s at most, and in a market with open interest the publisher pushes on a 10 bp move
  or every 60 s; on every 5 bp move in v3.2).
- **Referrals.** A trader sets a referrer once (`setReferrer`; not themselves). From then on their fees are
  `referralDiscountBps` (5%) lower and the referrer is credited `referralShareBps` (10%) of each fee, collected with
  `claim`. In Upside markets the referrer's part comes out of the house's share, and if the vault cannot pay a
  winner in full the referrer is shorted first. The owner can change both within a floor: the house keeps at least
  15% of a Turbo winner's profit share after discount and referral share. Accepted: anyone can refer themselves
  from a second address and take both the discount and the share, worth about 14.5% of their fees; treat it as a
  fee cut anyone may claim, not as revenue that only goes to real referrers.
- **DRY on net results, capped and decaying** (reduces N-07). Each close or liquidation reports its result to the
  token, capped at 1% of the position's notional; DRY is minted only when an account's running net result makes a
  new low, at 100 per USDC halving as total rebated losses pass 1,000,000 USDC (`RewardToken.rebateFor`). A hedged
  pair on two accounts still mints on the losing account, so farming is now about eight times dearer per DRY but
  not closed (`test_N07_hedgedPairsStillBuyDryAtAProductionCost`).
- **Latency.** Direct trades (Standard markets, 100x and below) accept an on-chain price up to 10 s old (30 s in
  v3.1), and the keeper publishes on any 5 bp move (15 bp in v3.1). From v3.3 it pushes only where a price is needed:
  on a 10 bp move or every 60 s in markets with open interest or orders, every 30 minutes in idle ones. Fills and
  liquidations carry their own signed price.
- **A second keeper.** The keeper has an executor-only mode (`KEEPER_MODE=executor`) so someone other than the
  publisher can fill orders and liquidate; fills never depend on one operator's uptime.
- **Prizes.** `PrizeDistributor` holds season prize pools (anyone can fund one) and pays them out from a Merkle
  root of results the owner publishes; each winner claims once, inside a claim window. Nothing can be taken out
  any other way: after the window, what is left rolls into a later season.
- **Governance hand-over.** `script/Governance.s.sol` moves the engine and the oracle to a `TimelockController`
  whose proposer is a Safe. It is built and tested; the testnet deployment stays with its deployer key.
- Tests: `contracts/test/EngineV32.t.sol`, `PrizeDistributor.t.sol`, `Governance.t.sol`, and the earlier suites
  updated for the new fee paths; the invariant suite runs over the split engine.

## Leverage bands and the top-band gate (v3.3)

v3.2 capped BTC and ETH Turbo at 1000x because a hedged pair keeps what the price runs past a liquidation before the
keeper acts. v3.3 prices that overshoot instead: each band up keeps more of a win, liquidates sooner and holds a
position longer, and the top bands stay closed until the keeper is measured fast enough for them. The BTC and ETH
Turbo schedule (`Deploy.s.sol`, `turboBands`), with what the model below leaves the house per hedged pair:

| Band, up to | 1000x | 2000x | 3000x | 5000x |
| --- | --- | --- | --- | --- |
| Liquidation at a loss of | 90% | 90% | 80% | 80% |
| House share of a win, BTC / ETH | 20% / 20% | 26% / 29% | 26% / 31% | 42% / 48% |
| Minimum hold | 5 s | 10 s | 10 s | 10 s |
| House edge per pair, 0.5 s keeper, volatile day, BTC / ETH | +0.16 / +0.14 | +0.15 / +0.15 | +0.17 / +0.17 | +0.20 / +0.20 |
| Break-even overshoot, BTC / ETH | 2.8 / 2.8 bp | 1.8 / 2.0 bp | 1.5 / 1.8 bp | 1.5 / 1.7 bp |

EUR Turbo (5000x) and gold Turbo (2500x) keep one band each on the v3.2 terms (90%, 20%, no hold), where the pair
loses even on the volatile day.

- **Terms by band.** A position takes the terms of the band its leverage `ceil(size / margin)` falls in, stored
  with it at open. An increase takes the merged position's band and a margin removal the higher leverage's, each
  keeping the stricter of every term; a top-up never loosens them. Bands only get stricter as leverage rises
  (`setLeverageBands`: up to six; thresholds 50% to 90% and never rising, shares from `profitShareBps` to 50% and
  never falling, holds 0 to 300 s and never falling), and `setMarket` cannot raise a market's maximum above its top
  band. `quoteTerms(trader, marketId, size, margin)` gives the terms an open would get. Tests:
  `contracts/test/EngineV33.t.sol`.
- **The farm, priced.** A hedged pair on two accounts, both self-referred to a third: one leg is liquidated past its
  threshold and the other closes on the same move. Per pair, in margins of one leg, the house keeps
  `0.98 - (1 - 0.855 s) * min(lambda * move, 10)`: the liquidated margin less the 2% liquidator fee the farmer takes
  back as keeper (0.98), against the winning leg's profit at leverage `lambda` on the move it is paid on (the
  liquidation distance plus the overshoot), capped at 10 margins, less the band's share `s` after the 5% referral
  discount and the 10% referral share (0.855 = 0.95 x 0.9). With the keeper filling on the first published price
  past the liquidation within 0.5 s, the mean overshoot on a day twice as volatile as usual is 0.8 to 1.1 bp and
  every band is ahead (the table). With a keeper held to one price a second, the model's worst case on that day
  falls to +0.025 (BTC) and +0.004 (ETH) at 5000x, while 2000x stays near +0.08 (+0.07 on ETH): hence the 2000x
  launch. `contracts/test/BandFarm.t.sol` reproduces it: the engine pays the farm what the formula says in every
  band, within a thousandth of a margin; every band is ahead 1 bp past the liquidation and the 3000x and 5000x bands
  are behind at 2 bp; the launch refuses 3000x and 5000x legs; the 1000x winner waits its 5 s.
- **The hold.** 5 s in the 1000x band and 10 s above, in block time from the last open, increase or top-up (or a
  margin removal that lengthened it). Closes, take-profits, stop-losses and close orders inside it revert
  `HoldNotOver`, and an order stays on the book until it is over; liquidation and settlement never wait, so a hold
  never shields a loser. It is aimed at traders who see the next price coming on faster venues: at 1000x one who
  sees it 0.3 bp ahead makes +0.025 of a margin per round trip with no hold, and 5 s halves that on a normal day and
  leaves nothing on a volatile one.
- **The cap.** At most $5M of notional in one Turbo position (`setMaxPositionSize`, `PositionTooLarge`), so a farm
  needs hundreds of accounts to hold a side.
- **The guardian's limits.** The guardian (the keeper's key at deploy; `setGuardian`) can cap opens and increases in
  a market below its maximum for at most an hour per call (`setLeverageGuard(marketId, maxLeverage, duration)`:
  `maxLeverage` at least 1x and below the market's, `duration` 1 to 3,600 s) and lift the cap
  (`clearLeverageGuard`). It cannot raise leverage, open a band, change terms or touch open positions; orders resting
  above the cap wait for it to lapse. The owner can do the same and can always clear it. The keeper's volatility
  guard (`GUARD=1`, off by default) uses it to cap BTC and ETH Turbo at 1000x while the median's 1 s volatility runs
  above twice the normal day's or a single 1 s move passes 6 sigma, and while the keeper's own p95 is over 1 s, its
  loop stalls or a feed goes quiet (`GUARD_STALL_MS`: 5 s in the code, 15 s on the testnet keeper, whose public RPC
  stalls the loop 5 to 6 s every few minutes); it re-arms before the hour lapses and clears after a 60 s cool-down.
  `contracts/test/GuardianCalls.t.sol` encodes the calls as the keeper does.
- **The gate.** The 3000x and 5000x bands of BTC and ETH Turbo are listed but closed: the markets' maximum is 2000x,
  and an open above it reverts `LeverageOutOfRange`. They open together, one owner call per market
  (`setMarket(id, true, 5000, 1e15, 1e15)`; `setMarket(..., 2000, ...)` closes them again), once all three hold:
  the live keeper's `/health` (published as `status/keeper.json`) shows `latency.liquidation.p95Ms` at most 500 and
  the median's noise estimate at most 0.5 bp for BTC and for ETH (the larger of `noise.<feed>.etaAcBp` and
  `etaSigBp`; `sd1sBp` is the plain 1 s move, ordinary volatility that the edge model already carries), and the
  guard has armed and cleared on testnet (a `LeverageGuardSet` from the guardian with a cap, then one with none).
  The testnet keeper runs with `GUARD=1` (`GUARD=0` turns it off). The
  guardian cannot open the bands.
- **What remains.** The overshoot is a distribution: the bands break even 1.5 to 3 bp past the liquidation, and the
  tail is heavy, since a pair caught by a large jump can cost the house up to about 5 to 7 margins (the profit cap).
  At the top bands a 2 bp overshoot already puts the house behind. A keeper that falls behind, a feed that pauses or
  a spike the guard misses can turn a band negative while it lasts: the house is ahead on average at the model's
  parameters, not on every pair. Once the top bands are open, keep watching the gate's three numbers, and close them
  again with `setMarket(..., 2000, ...)` if they slip.

## One-signature set-up and the relay

A trading key can be approved by one owner signature that anyone sends
(`AgentAccountFactory.createAccountWithAgentBySig`; `docs/sign-to-trade.md`). What it rests on, and what it leaves
open:

- **Trust in the deploying factory.** An account takes a key from its owner (`setAgent`) or from the factory that
  deployed it (`setAgentFromFactory`; anyone else gets `NotFactory`), and that factory calls it only for a set-up the
  owner signed. So only the deploying factory can approve a key besides the owner. Fund only accounts of the venue's
  factory (`accountOf(owner)` on the `agentFactory` in the deployment file), never one deployed by anyone else.
- **What a signature binds.** The message ends with `setupHash`: the chain, the factory, the owner, the key, its
  expiry and caps, the owner's nonce (`nonces`) and a deadline. It works once and only until the deadline
  (`SignatureExpired`; a replay, another signer or other parameters get `InvalidSignature`). ECDSA is tried first,
  so an owner with an EIP-7702 delegation signs as an EOA, then ERC-1271 for an owner with code. `setAgent`'s checks
  apply, and nothing moves from the owner: `msg.value` goes to the key as gas.
- **Not stopped.** The message names the key, its leverage and margin caps and its expiry before the hash (review
  MEDIUM-6), so a page cannot widen the limits unseen. A look-alike page can still ask the owner to approve its own
  key: the address in the wallet is then the attacker's, and a trader cannot tell one key's address from another's
  unless they compare it with what the app shows. Such a key can trade the account, and lose its money, within the
  signed limits until its expiry; it can never withdraw. Revoke unknown keys. The relayer chooses `msg.value` (the
  key's first gas) and when to send. Keep deadlines short: the app signs for 10 minutes and the relay takes at most
  15 (the test vectors use 30).
- **Per-run budgets.** The relay (`keeper/src/setup-relay.mjs`) checks the request's shape, windows, limits and
  signer, and simulates the call before it spends gas: 5 set-ups an hour per client IP (behind a trusted proxy, read
  from the right of `X-Forwarded-For`), 3 a day per wallet, and a gas budget of 2 native USDC an hour and 20 a day.
  These live in memory, so they start again whenever the keeper restarts. The 10,000 practice dollars are minted
  once per owner and run, unless the account already holds that much.
- **No relay from GitHub Actions.** The keeper no longer runs on GitHub Actions, and a runner never serves the
  public: the Cloudflare quick tunnel that did is gone. The relay is reachable only where the keeper runs on a host
  with a public address. A live deployment runs `ops/setup-relay` (a Cloudflare Worker or a Node server) behind TLS,
  with the relayer key in a secret store and rate-limit counters shared across instances.

## Independent review, 11 November 2026

An independent agent reviewed the v3.3 release (contracts, keeper, relay and app) and wrote a proof of concept for
each high finding; the fixes turn them round into regression tests.

| Finding | Status |
| --- | --- |
| HIGH-1 The keeper's volatility guard called functions the engine does not have, so it could never arm | Fixed: the engine's `setLeverageGuard(bytes32,uint16,uint32)`, with a duration, and `clearLeverageGuard`; an ABI test (`GuardianCalls.t.sol`, `keeper/test/guard.test.mjs`) and an end-to-end arm and clear |
| HIGH-2 Thin house edge at the top bands | Fixed: a 5 s hold on the 1000x band; the 3000x and 5000x bands closed at launch behind measured gates (`BandFarm.t.sol`) |
| MEDIUM-3 The onramp session server's rate limit could be dodged with a spoofed `X-Forwarded-For` | Fixed: the client IP is read from the right, the entry the trusted proxy appended |
| MEDIUM-4 Clickjacking of framed widget trades in browsers without IntersectionObserver v2 | Fixed: those browsers get a link that places the trade in the app's own tab |
| MEDIUM-5 The median collapsed to one venue when the other two went quiet | Fixed: a feed three venues list needs two of them; a lone venue counts only within 25 bp of the last agreed price |
| MEDIUM-6 Phishing surface of sign-to-trade: the wallet showed a fixed text and a hash | Fixed in the v3.3 contracts: the message names the key, its limits and its expiry; live with the next deployment |
| L-7 A self-liquidation takes back the 2% liquidator fee | Counted in the farm model (the 0.98 above) |
| L-8 A margin removal into a band with a longer hold did not restart the hold | Fixed (`EngineV33.t.sol`) |
| L-9 The keeper does not replace a transaction stuck unmined | Open |
| INFO-10 to INFO-12 | Noted |

## Closed in v2

| v1 finding | v1 outcome | v2 outcome (measured) |
| --- | --- | --- |
| H-01 hedged pair drains LPs through the staker share | attacker +9,450 per cycle | attacker -1,700 (fees), LPs +1,700; fuzzed over 4 cycles |
| M-02 hedged open interest freezes withdrawals | < 3,001 of 1M withdrawable | reserve is on net skew: hedged 3M reserves 0 (readiness, AUD-C-4: on the worst side, 45,000 for that pair) |
| M-03 LP exits before a winner closes | shortfall > 190,000, other LP wiped out | exit is at marked value; trader paid in full |
| M-04 deposit just before a liquidation | newcomer takes > 90% | newcomer buys in at marked value; incumbents keep 90,865 of 98,000 |
| M-05 blocklisted trader's position is immovable | close and stop revert | position closes; payout parked in `claimable` for the same address |
| L-05 stake just before yield arrives | takes 99% of the pot | yield is streamed; a just-in-time staker earns 0 |
| Same-block open/close on two known prices | risk-free profit | a close needs a price published after the open |
| Limit order validated only when placed | 100x fill after a cut to 10x | re-validated at fill |
| Limit fills then stops out on a gap | two sets of fees | order does not fill through its own stop |
| Owner can freeze withdrawals via `maxOiToNavBps` | yes | bounded 0.5x to 10x |

Found and fixed while testing v2:
- A deposit made above the high-water mark was charged the 15% staker share on gains from before it existed
  (a 1,000,000 deposit lost up to 150,015). The mark now blends in the issue price of new shares.
- The lens reported "liquidatable at any price" for positions that were healthy once funding owed exceeded the
  threshold. Liquidation itself was unaffected.

## Open

**Medium**
- **Turbo's margin of safety depends on keeper speed and volatility.** The overshoot a hedged pair keeps grows with
  leverage x volatility x the square root of the keeper's delay. The keeper no longer works on a tick: it reacts to
  each quote and sends a crossed liquidation with its price inside, at worst at the turn of the next whole second
  (the oracle takes one price per feed per second). At the launch caps (2000x on BTC and ETH Turbo) it is a loss for
  the pair even on a day twice as volatile as usual, but a keeper that falls behind, a feed that pauses or a much
  larger spike can turn it, and every band breaks even 1.5 to 3 bp past the liquidation. Watch the keeper's
  `/health`: `latency.liquidation.p95Ms`, `slow` (the last hour's p95 over 2 s) and the gas runway; lower the cap
  (`setMarket`, or the guardian's `setLeverageGuard`) or pause before a known event.
- **Hedged pairs can still buy DRY** (N-07, reduced in v3.2). Minting on net results with a 1%-of-notional cap
  and decay makes it about eight times dearer, but a pair on two accounts still mints on its losing account.
  LPs are not harmed; honest stakers are diluted.
- **Staker share is settled at epoch boundaries.** Exiting before `settleEpoch` and re-entering after avoids
  it; entering just before pays part of it on earlier gains.
- **100x straddle on gaps**, now bounded by the 10x profit cap.
- **A market with an unusable oracle is marked at zero**, which mis-states NAV for epoch settlement and exits.

**Low**
- Direct trades (Standard markets, 100x and below) can use an on-chain price up to 10 s old. A bot that sees a
  jump of 12 bp or more on the exchanges before the publisher pushes it can trade the old price; the v3.2
  simulation puts that at about +$27k a month for 5% of accounts racing it. Keeper orders, which the app always
  uses, fill at a newer price and close it; a pull oracle (Pyth, Stork) does the same for direct trades. That
  estimate assumed a push on every 5 bp move; v3.3 pushes on a 10 bp move or every 60 s where there is open interest
  or an order, so the stored price can trail further between pushes. In an idle market it can be 30 minutes old, and
  a direct trade there reverts `OraclePriceStale` until the next push.
- The keeper does not replace a transaction stuck unmined at a higher fee: it gives up on the receipt and re-reads
  the key's pending nonce, so later sends from that key queue behind it (review L-9).
- The reserve nets only within a market (a perp long against a future short on the same asset still reserves).
- An expired future is not settled until someone calls, and settles at the first price submitted afterwards.
- A price stamped in the future stays usable for up to twice `maxPriceAge`.
- `maxConfBps` is not tied to leverage; at 100x a 0.5% band costs half the margin on entry.
- Splitting an order across accounts lowers the skew surcharge.
- `setMaxProfitMultiple` applies to positions already open. No timelock on owner parameters until the
  governance hand-over (`script/Governance.s.sol`) is run.
- Self-referral from a second address takes the referral discount and share (about 14.5% of fees).
- Valuing many markets is paid by every open, deposit and withdrawal (about 23k gas per active market).
- `PublisherOracle.updatePriceFeeds` is payable and keeps any value sent. A blocklisted staker cannot claim.

## Trust assumptions

- **Testnet oracle.** `PublisherOracle` trusts its publisher key completely. It must not secure real funds. The
  publisher signs the median of Kraken, Coinbase and Bitstamp: a feed three venues list needs two of them, and a lone
  venue counts only within 25 bp of the last price two agreed on (review MEDIUM-5).
- **Owner.** Can list markets, set a market's fee mode while it has no open interest, set leverage bands, position
  caps and the guardian, and change fees, the profit share and referral terms within hard-coded bounds; cannot move
  user funds. Ownership is two-step. Use a multisig and a timelock (`script/Governance.s.sol`).
- **Guardian.** Can cap a market's leverage for new risk for at most an hour per call, and lift the cap; nothing
  else (above).
- **Keepers.** Liquidation, order execution and settlement are permissionless but someone has to do them.
- **Arc.** USDC can blocklist addresses; payouts to a blocklisted trader are parked, never redirected. If the
  engine or vault were blocklisted the system would stop; the wiring is immutable.

## Agent accounts (added with the Nexus merge)

`AgentAccount` lets approved agent keys trade for an owner within a policy; only the owner can move tokens out
(fuzzed in `AgentAccount.t.sol`). What a policy does **not** stop, by design:

- An agent can lose the account's money trading, up to its margin cap per position, in any allowed market.
- An agent can execute the account's own triggered orders from its own address and collect the engine's
  execution fee (0.1 USDC per order by default): the same fee any keeper earns.
- Revoking an agent stops new actions at once; its open positions and orders stay for the owner to manage.
- The factory lets anyone create the account for an owner; the owner is fixed at creation and nothing else is.

The MCP server adds off-chain limits on top (notional cap, allowed markets, price band, confirmation) and refuses
to run with the owner's key.

## Testnet operations

The deploy workflow derives every role key (publisher, keeper and guardian, the set-up relayer, agents) from
`DEPLOYER_KEY`, so that one GitHub secret is the whole key set. It is a throwaway testnet key: rotate by
redeploying with a new one.
