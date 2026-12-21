# 0200 Hand every owner role to a Safe and a 48 h timelock at deploy (G6)

Status: accepted. Area: governance.

## Problem

After a deploy, the deployer's key owns the engine (every fee, risk limit, market, the guardian and the pause), the
PrizeDistributor, and the engine extension's own owner slot. `OWNER_ADDRESS` only *offers* the engine to another
address, and `script/Governance.s.sol` is a separate run that someone has to remember, after which the deployer still
held power in between. One stolen or careless key could change any setting at once, with no notice to traders or the
house. Goal: after a mainnet deploy, no plain key holds any power, every owner change waits 48 h in public, and an
emergency stop exists that can only stop new risk.

## Options

A. **The hand-over inside the deploy script** (`GovernanceHandover`, inherited by `Deploy`). The Safe is created first
   (at its deterministic address), then a TimelockController (delay 0, the deployer its only proposer) and an
   AccessManager (the timelock its only admin). After listing markets, every ownership is offered (the engine to
   the manager, the rest to the timelock) and one batch is scheduled at zero delay: accept every ownership, give the
   Safe PAUSER for the breaker only, make the Safe proposer and canceller, raise the delay to 48 h. The deployer
   renounces PROPOSER and CANCELLER right after scheduling, then executes (unless someone already has). Mandatory off
   test chains; the script checks the end state before it ends.
B. **A separate post-deploy script** (today's `Governance.s.sol`, extended). Same end state, but a second run: the
   deployer owns everything between the two, and a mainnet deploy can finish without it.
C. **A one-shot on-chain hand-over contract.** The deployer offers each ownership to a contract whose single call
   accepts them and wires the Safe, timelock and manager. Atomic, but it is more code to audit and deploy, and while
   it holds the ownerships the contract itself is the trusted party.
D. **Safe and timelock, with a PAUSER role written into the engine** (no AccessManager). Needs an engine change and a
   re-audit of the access paths; conflicts with work in flight on the engine.

| Criterion | A | B | C | D |
| --- | --- | --- | --- | --- |
| Trader safety | 5 | 4 | 5 | 5 |
| Vault solvency | 5 | 4 | 5 | 5 |
| Fairness | 5 | 5 | 5 | 5 |
| Trust and resilience | 5 | 3 | 4 | 4 |
| Compliance and responsible design | 5 | 4 | 5 | 4 |
| Simplicity | 3 | 4 | 2 | 2 |
| **Total** | **28** | 24 | 26 | 25 |

Chosen: A. Runner-up: C.

## Details

- **Why the zero-delay batch is safe.** Until the batch runs, the deployer is the timelock's only proposer and
  canceller and holds no role in the manager; the Safe gets its roles inside the batch. The deployer renounces both
  roles in the transaction after `scheduleBatch`, so from then on no one can schedule another operation or cancel this
  one, and the only executable operation is the hand-over. Anyone may execute it (open executor): whoever does,
  the end state is the same, and the script's own `executeBatch` is skipped if it is already done
  (`LaunchGovernance.t.sol: test_frontRunOfTheHandoverBatch_leavesTheDeployerNoRole`).
- **If the batch fails**, Ownable2Step leaves the deployer the owner (offers are only accepted inside the batch), so
  nothing is stranded; the script simulates everything before broadcasting and refuses on any failed end-state check.
- **The Safe first.** Its creation is the first transaction: anyone can create the same clean Safe at the same address,
  and if someone does, the rerun accepts it before anything else exists.
- **AccessManager in front of the engine** gives the Safe one function (the breaker) without the timelock, and keeps
  every other engine function, the manager's own settings and the vault settings that arrive later behind ADMIN,
  which only the timelock holds. The engine is unchanged.
- **Guardian.** The keeper stays the engine's guardian (KEEPER_ADDRESS, required and not the deployer off test chains):
  it can only cap leverage below a market's maximum for an hour at a time. It is the one plain key with a role, and
  the role can only tighten (record 0201).
- Inputs and checks: record 0201 and `docs/mainnet/governance.md`.
