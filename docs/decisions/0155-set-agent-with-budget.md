# 0155 Approve a key and its daily budget in one call (setAgentWithBudget)

Status: accepted. Area: vault-accounts.

## Problem

A key and its daily budget took two calls (`setAgent`, then `setAgentBudget`). Between them, or if the second
failed or was forgotten, the key traded with no daily cap; and `setAgent` pays the key its gas before any budget
exists, so a key's own code could trade inside that window.

## Options

A. **`setAgentWithBudget(agent, expiry, maxLeverage, maxMargin, perDay)`**, payable, owner only, all or nothing:
   the budget is written first, then `setAgent`'s checks, then `msg.value` goes to the key. A zero budget is
   refused (use `setAgent` for none).
B. **A budget argument on `setAgent` itself.** Same effect, but breaks every caller of the existing shape (app,
   SDK, MCP, tests) for a change that is additive.
C. **Multicall the two calls.** Atomic, but `multicall` is not payable, so a key cannot be funded in it; and every
   integrator has to know to batch.

| Criterion | A | B | C |
| --- | --- | --- | --- |
| Trader safety | 5 | 5 | 4 |
| Vault solvency | 3 | 3 | 3 |
| Fairness | 4 | 4 | 4 |
| Trust and resilience | 5 | 4 | 4 |
| Compliance and responsible design | 5 | 5 | 3 |
| Simplicity | 4 | 3 | 4 |
| **Total** | **26** | 24 | 22 |

Chosen: A. Runner-up: B.

Test: `AgentAccount.t.sol` `test_setAgentWithBudget_setsBoth_forwardsGas_allOrNothing` (fails before: no such
function).
