# 0153 A season's prize claims stop at its allocation (AUD-C-6, P3)

Status: accepted. Area: vault-accounts.

## Problem

`PrizeDistributor` checks that a season's published `allocated` is funded, but claims were checked only against
the Merkle tree. A tree (an indexer bug or a bad publish) whose leaves sum to more than `allocated` would pay the
difference out of USDC that belongs to other seasons, which share the contract's balance.

## Options

A. **Cap claims at `allocated`** (`AllocationExceeded`; `canClaim` false). One comparison per claim; a bad tree
   pays first come first served up to its season's own money, the rest must be re-published under a new season.
B. **Publish the leaves' sum on-chain** (verify the tree's total at publish). Needs every leaf on-chain: gas grows
   with winners, defeats the Merkle design.
C. **Separate escrow contract per season.** Isolation by construction, but a deployment per season and a
   different funding flow for the app and indexer.

| Criterion | A | B | C |
| --- | --- | --- | --- |
| Trader safety | 4 | 4 | 4 |
| Vault solvency | 4 | 4 | 4 |
| Fairness | 4 | 5 | 4 |
| Trust and resilience | 5 | 4 | 5 |
| Compliance and responsible design | 4 | 4 | 4 |
| Simplicity | 5 | 2 | 2 |
| **Total** | **26** | 23 | 23 |

Chosen: A. Runner-up: C.

Test: `PrizeDistributor.t.sol` `test_audC6_claimsStopAtTheSeasonsAllocation` (fails before: does not compile, and
without the cap the second claim takes season 2's money).
