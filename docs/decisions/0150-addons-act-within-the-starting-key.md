# 0150 Add-ons act within the limits of the key that started them (AUD-C-1, P1)

Status: accepted. Area: vault-accounts.

## Problem

A TWAP or strategy is placed by the add-on contract (`TwapOrders`, `Strategies`), which the account approves as an
agent. The starting key's policy was checked once, at start. After that every slice or open was checked only
against the add-on's own approval: it did not count against the key's daily budget, ignored a key's narrowed
caps, and went on after the owner revoked the key (the add-on itself stayed approved). Revoking a key therefore
did not stop what it had started.

## Options

A. **Re-check at every order** through a new `AgentAccount.createLimitOrderFor(starter, p)`: the add-on's own
   policy and, unless the starter is the owner, the starter's policy as it is then (approval running, caps,
   market list), both daily budgets charged. The add-on stores the starter and its start time; at the next poke a
   starter that is revoked, expired, or re-approved after lapsing (`agentSince` later than the start) ends the
   TWAP or pauses the strategy, dropping its open order. `due()` reports these so keepers clean them up.
B. **Revoke cascades from the account**: `revokeAgent` calls each add-on to stop what the key started. Couples the
   account to every add-on (unknown set, gas unbounded, a failing add-on could block a revocation).
C. **Per-starter approvals of the add-on** (one policy per key and add-on in the account). Correct, but a wider
   storage and UI change, and budgets still need charging per order.

| Criterion | A | B | C |
| --- | --- | --- | --- |
| Trader safety | 5 | 4 | 5 |
| Vault solvency | 4 | 4 | 4 |
| Fairness | 4 | 4 | 4 |
| Trust and resilience | 5 | 2 | 4 |
| Compliance and responsible design | 5 | 4 | 4 |
| Simplicity | 4 | 2 | 2 |
| **Total** | **27** | 20 | 23 |

Chosen: A. Runner-up: C.

## Details

- A key calling `createLimitOrderFor` itself gains nothing: it is checked against its own policy first (and only
  an add-on, an approved agent, can reach it at all).
- Closes and cancels are not re-checked: they only reduce exposure.
- Resuming a paused strategy makes the resumer the starter, held to its caps (`AgentPolicyExceeded`).
- Revoke-then-re-approve does not revive an add-on: `agentSince` moves, so it counts as lapsed.
- Views: `TwapOrders.twapStarter(account, market)`, `Strategies.starterOf(id)`, `AgentAccount.agentSince(key)`.
  Event `StarterGone` on both add-ons.

Tests: `TwapOrders.t.sol` and `Strategies.t.sol`, `test_audC1_*` (they do not compile, so fail, before).
