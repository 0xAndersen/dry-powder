# 0152 Signed key set-ups: short-lived, cancellable, naming the network and factory (AUD-C-8, AUD-A-6, P3)

Status: accepted. Area: vault-accounts (contract half of AUD-A-6; the app's display is a follow-on).

## Problem

A signed set-up (`createAccountWithAgentBySig`) could carry any deadline, even "never", and nothing but using it
spent its nonce: a signature an owner gave and then thought better of stayed usable, also after the owner revoked
the key it approves (the relayed set-up approves it again). The message did not say which network or factory it
was for, so an owner could not tell a Live (real USDC) approval from a practice one in the wallet prompt.

## Options

A. **Bound, cancel, name.** Deadline at most `MAX_SETUP_WINDOW` (1 h) ahead when relayed; `cancelSetupsFor(owner)`
   (owner or the owner's account) jumps the nonce by 2^64, which `revokeAgent` calls behind a gas floor
   (`InsufficientGas` below 60k; a refusing factory never blocks the revocation); the message gains `Network:`,
   `Factory:` and `Signature valid until` lines.
B. **Per-signature cancellation** (a mapping of cancelled digests). Precise but the owner must know each pending
   digest; a revoke cannot find them.
C. **Short deadlines only.** Shrinks the window, leaves the revoke-then-relay hole for its length, still unnamed.

| Criterion | A | B | C |
| --- | --- | --- | --- |
| Trader safety | 5 | 4 | 3 |
| Vault solvency | 3 | 3 | 3 |
| Fairness | 4 | 4 | 4 |
| Trust and resilience | 5 | 3 | 3 |
| Compliance and responsible design | 5 | 4 | 3 |
| Simplicity | 4 | 2 | 5 |
| **Total** | **26** | 20 | 21 |

Chosen: A. Runner-up: C.

## Details

- The window is checked at relay time (`deadline <= now + 1 h`): a signature with a farther deadline only works in
  its last hour. Builders take the deadline from the chain clock (the app uses 10 minutes).
- The jump is 2^64 so that set-ups signed ahead for later nonces die too.
- Network names: 5042 "Arc mainnet (chain 5042), Live: real USDC"; 5042002 "Arc Testnet (chain 5042002),
  Practice: test money"; 31337 "a local test chain (chain 31337), Practice: test money"; else "chain <id>".
- The vectors (`contracts/test/fixtures/agent-setup-vectors.json`) are regenerated, now with messages on four kinds
  of chain; `sdk/src/agent-setup.ts` and `frontend/src/lib/agent-setup.ts` build the new lines
  (`agentSetupNetwork`, `AGENT_SETUP_MAX_WINDOW`).
- Relaying costs about 30k more gas (the two addresses' hex and the deadline in the text).

Tests: `AgentAccountBySig.t.sol` `test_audC8_*` (fail before: no window, no cancel, no network line), the vector
test, `sdk/test/agent-setup.test.mjs`, `frontend/test/agent-setup.test.mjs`.
