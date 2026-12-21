# 0154 Agent accounts forward exactly the oracle's fee (AUD-C-7, P3)

Status: accepted. Area: vault-accounts.

## Problem

`AgentAccount.openPosition`, `closePosition` and `removeMargin` forwarded the whole `msg.value` to the engine. The
engine pays Pyth and refunds the excess to its caller, the account, which has no `receive`: any excess made the
call revert (`RefundFailed`), a close included. Wallets and agents routinely send a little more than the fee.

## Options

A. **Forward the exact fee** (`engine.pyth().getUpdateFee`), refund the rest to the caller; a caller that refuses
   it does not undo the call, the rest stays in the account (`RefundKept`).
B. **Give the account a `receive`** and keep forwarding everything: the excess piles up in the account silently,
   the caller loses it without a trace.
C. **Revert on any excess** (exact value required). Wallet estimates and fee changes between quote and send would
   fail exits.

| Criterion | A | B | C |
| --- | --- | --- | --- |
| Trader safety | 5 | 4 | 2 |
| Vault solvency | 3 | 3 | 3 |
| Fairness | 5 | 3 | 4 |
| Trust and resilience | 5 | 4 | 2 |
| Compliance and responsible design | 5 | 3 | 3 |
| Simplicity | 4 | 5 | 4 |
| **Total** | **27** | 22 | 18 |

Chosen: A. Runner-up: B.

Notes: with less than the fee, the engine still refuses (`InsufficientOracleFee`). On Arc the native value is USDC,
so what `RefundKept` leaves is withdrawable with `withdraw(usdc, …)`; on a chain with a separate native coin it
would stay in the account (no such deployment). Tests: `AgentAccount.t.sol` `test_audC7_*` (fail before: the
excess reverts the call; the event does not exist).
