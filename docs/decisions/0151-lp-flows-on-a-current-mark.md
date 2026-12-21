# 0151 LP entries and exits priced on a current mark (AUD-C-3, P2)

Status: accepted. Area: vault-accounts.

## Problem

The vault prices shares on its mark (realised balance adjusted by the engine's unrealised trader PnL), which
uses the last price Pyth holds for each market, however old. An LP who knows the real price has moved can
deposit or withdraw against the stale mark: enter before a loss reaches the mark, leave before a win does.
The higher/lower rule (entry at the higher of realised and marked, exit at the lower) bounds this but cannot
stop it when the mark itself is wrong.

## Options

A. **Sync while current, queue otherwise.** The ERC-4626 calls work only while every market with open interest
   has a usable price no older than `syncMaxAge`; otherwise `max*` return 0 and LPs queue
   (`requestDeposit`/`requestRedeem`), settled by anyone with `settle(accounts, priceUpdate)` on prices
   published after the request, from a later block. Exits time out after `requestTimeout` so they are never
   stuck (tightened by 0158).
B. **Always async (ERC-7540 only).** Simplest to reason about, but every LP flow takes two transactions and a
   keeper, even with no open interest; integrations expecting ERC-4626 break.
C. **Price update attached to every sync call** (pull the price inside deposit/withdraw). The caller still picks
   which published price to push: it does not remove the choice, only shortens it.
D. **Fees or a delay on LP flows.** Makes the trade costlier, never impossible; taxes honest LPs.

| Criterion | A | B | C | D |
| --- | --- | --- | --- | --- |
| Trader safety | 4 | 4 | 4 | 4 |
| Vault solvency | 5 | 5 | 3 | 3 |
| Fairness | 5 | 4 | 3 | 2 |
| Trust and resilience | 4 | 4 | 3 | 4 |
| Compliance and responsible design | 4 | 4 | 4 | 3 |
| Simplicity | 3 | 4 | 4 | 5 |
| **Total** | **25** | **25** | 21 | 21 |

Chosen: A (ties with B on points; A keeps ERC-4626 working whenever it is safe, which B gives up for nothing).
Runner-up: B.

## Details

- `setMarkRules(syncMaxAge 0..1 day, requestTimeout 5 min..1 day)`, owner of the venue only; defaults 0 and 1 h.
  The deploy script sets (1 h, 1 h) on Arc Testnet and local chains only (`_setMarkRules`).
- A settlement needs every market with open interest to have a usable price published after the request and no
  older than max(engine `maxPriceAge`, `syncMaxAge`): the settler cannot pick an older price.
- Queued USDC sits outside the house balance (`pendingDeposits()`); queued shares sit in the vault
  (`pendingRedeemShares`) and keep their claim until burned. Locked shares cannot be queued.
- An exit larger than the free liquidity waits; an exit whose address refuses USDC waits (`RedeemWaiting`), the
  rest of the batch settles (each payment runs in a self-call that reverts alone).
- Events: `DepositRequested`, `RedeemRequested`, `DepositCancelled`, `RedeemCancelled`, `DepositSettled`,
  `RedeemSettled(onTimeout)`, plus the ERC-4626 `Deposit`/`Withdraw` on settlement.

Tests: `VaultRequests.t.sol` (unit tests and an invariant suite: USDC covers house, staker yield and queued
deposits; queued shares are exactly the vault's own shares and the per-account queue adds up). Before the change
the tests do not compile (no queue) and a stale-mark deposit goes through.
