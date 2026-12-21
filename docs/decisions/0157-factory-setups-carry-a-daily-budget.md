# 0157 Factory set-ups carry a daily budget (key and budget atomically)

Status: accepted. Area: vault-accounts.

## Problem

`createAccountWithAgent` and `createAccountWithAgentBySig` approved a key with per-call caps only. A daily budget
needed a second transaction from the owner (who, in the signed flow, may have no gas at all), so most keys set up
the fast way had no daily cap: an agent could commit margin all day, one capped call after another.

## Options

A. **`perDay` in both factory set-ups, required above 0** (`InvalidPolicy`); old shapes removed; the signed message
   gains `Daily budget: <perDay> USDC` and the type hash `uint128 perDay`; builders refuse 0.
B. **Optional `perDay` (0 = none) in new overloads, old shapes kept.** Compatible, but the unsafe shape stays the
   easy one, and overloads make the ABI ambiguous for wallets and viem.
C. **A default budget in the account** (for example, one order a day) when none is set. Hidden limit the owner
   never saw or signed.

| Criterion | A | B | C |
| --- | --- | --- | --- |
| Trader safety | 5 | 3 | 4 |
| Vault solvency | 3 | 3 | 3 |
| Fairness | 4 | 4 | 3 |
| Trust and resilience | 4 | 3 | 3 |
| Compliance and responsible design | 5 | 3 | 3 |
| Simplicity | 4 | 3 | 4 |
| **Total** | **25** | 19 | 20 |

Chosen: A. Runner-up: C.

## Details

- `AgentAccount.initAgent` and `setAgentFromFactory` take `perDay` and write the budget before the approval
  (as `setAgentWithBudget`, 0155).
- Breaking for integrators: the app's one-transaction set-up and the keeper's set-up relay must send `perDay`
  (follow-ons); the SDK's and app's message builders already build it. The app's sign-to-trade passes an interim
  budget of one order a day (`SIGN_TO_TRADE_PER_DAY`) until the trader can choose it.
- The ABI modules are not regenerated in this branch (that breaks the app, keeper and MCP until they follow):
  run `node scripts/export-abis.mjs` with those follow-ons.

Tests: `AgentAccount.t.sol` (budget set with the key, zero refused), `AgentAccountBySig.t.sol` (relayed budget,
zero refused, changing it breaks the signature and the text), the regenerated vectors, the SDK and app builder
tests. All fail before (the shapes do not exist).
