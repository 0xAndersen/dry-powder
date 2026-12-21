# Governance on mainnet

After a mainnet deploy no plain key holds any power. Every setting the owner can change waits 48 hours in public
before it takes effect, and the one thing that can happen at once, the breaker, can only stop new risk: it never
stops a close, a liquidation, a margin top-up, a claim or a withdrawal.

Decision records: [0200](../decisions/0200-governance-handover.md) (how the hand-over works and why),
[0201](../decisions/0201-role-map.md) (the full role map, the Safe checks). Code: `contracts/script/Deploy.s.sol`,
`contracts/script/GovernanceHandover.sol`. Tests: `contracts/test/LaunchGovernance.t.sol`. Rehearsal:
`scripts/governance-sim.sh`.

## Who holds what

| Holder | What it is | What it can do |
| --- | --- | --- |
| **Safe** (v1.4.1 multisig, ≥ 3 owners, ≥ 2 signatures) | the team's keys, together | propose and cancel timelock operations; trip the breaker (PAUSER) |
| **Timelock** (OpenZeppelin TimelockController, 172,800 s) | a contract | owns everything; runs an operation 48 h after the Safe proposes it; anyone may execute a ready operation |
| **AccessManager** | a contract, owned by nothing, administered by the timelock | owns the engine; lets the Safe call `pause` and nothing else; every other engine function needs the timelock |
| **Keeper** (`KEEPER_ADDRESS`) | the keeper's key, as the engine's guardian | cap a market's leverage for new risk below its maximum, for up to an hour at a time, and lift the cap. Nothing else |
| **Deployer** | the key that ran the deploy | nothing |

The full function-by-function table, with each function's on-chain bounds, is in record 0201.

## How the hand-over runs

All inside `forge script script/Deploy.s.sol`, in this order:

1. **Checks, before anything is sent** (the script refuses and broadcasts nothing if one fails): the Safe inputs, the
   Safe's address and state, Pyth Core on Arc, explicit USDC and keeper addresses (record 0201 lists them all).
2. **The Safe**, created at its deterministic address (or accepted there, if it already exists and is still clean).
   It goes first so that if anyone creates the same Safe first, a rerun accepts it before anything else exists.
3. **The timelock** (delay 0 for now; the deployer is its only proposer and canceller; anyone may execute) and **the
   AccessManager** (the timelock its only admin).
4. **The venue**: oracle adapter, vault, token, engine, lens, accounts, add-ons, prizes, the twelve markets, the
   guardian, the price window.
5. **The offers**: the engine's ownership to the AccessManager, the engine extension's and the PrizeDistributor's to
   the timelock (Ownable2Step: nothing changes until accepted).
6. **One batch, scheduled at zero delay** on the timelock: accept every ownership; label PAUSER and give it the
   engine's `pause` only; grant PAUSER to the Safe; make the Safe proposer and canceller; raise the delay to 48 h.
7. **The deployer renounces PROPOSER and CANCELLER** in the next two transactions. From here no one can schedule
   anything else or cancel the batch.
8. **The batch is executed**, by the deployer, or by anyone who got there first: the result is the same, and the
   script skips its own execute if the batch is already done.
9. **The end state is checked** in the script: owners, pending owners, every timelock and manager role, the delay,
   the role of every engine owner function.

A local dry run (anvil with chain id 5042, real Safe bytecode, mocks at USDC and Pyth): **48 transactions** (14
contract creations), about **46.3M gas** estimated, which at Arc's 20 gwei base fee floor is about 0.93 USDC of gas.
The hand-over itself is 10 of them (Safe, timelock, manager, 3 offers, schedule, 2 renounces, execute).

## Changing a setting

1. The Safe proposes: `timelock.schedule(target, 0, data, 0, salt, 172800)`. For the engine, `target` is the
   AccessManager and `data` is `AccessManager.execute(engine, <the engine call>)`. For the PrizeDistributor, the
   target is the distributor itself.
2. It is public (`CallScheduled`) for 48 h. The Safe can `cancel` it.
3. After 48 h anyone calls `timelock.execute(...)` with the same arguments.

Opening the BTC and ETH Turbo 3000x and 5000x bands (`Deploy.s.sol` notes), season results for prizes, a new guardian:
all go this way. On mainnet the prize workflow's direct owner call becomes a Safe proposal.

## The breaker

The Safe trips it at once: a Safe transaction calling `AccessManager.execute(engine, pause())`. It blocks opens,
increases, margin removal and the filling of open orders. Closes, triggers, top-ups, liquidations, order cancels,
claims of parked payments and vault withdrawals keep working. Lifting it (`unpause`) is an ordinary owner call: 48 h
through the timelock. The guardian's leverage cap is the lighter brake: an hour at most, opens and increases only.

## Rehearse it

```
flock -o -w 7000 /home/claude/readiness/heavy.lock scripts/governance-sim.sh
```

On a local anvil only: deploys with the hand-over, shows an owner call refused before 48 h and executed after, the
Safe tripping the breaker and failing to lift it, a new position refused, and a close and a vault redeem going
through while it is tripped, then prints the dry run's transaction count and gas.

## Mainnet run (owner)

```
PYTH_ADDRESS=0x8250f4aF4B972684F7b336503E2D6dFeDeB1487a USDC_ADDRESS=0x3600000000000000000000000000000000000000 \
KEEPER_ADDRESS=<keeper> SAFE_OWNERS=<a>,<b>,<c> SAFE_THRESHOLD=2 \
  forge script script/Deploy.s.sol:Deploy --rpc-url <arc mainnet> --account <deployer>            # dry run first
  # then the same with --broadcast --slow
```

Before it: the items under "Governance" in [values-to-confirm](values-to-confirm.md). After it: check
`contracts/deployments/5042.json`'s (git-ignored, so local rehearsals never land in a commit: copy the real record into
`deployments/` on purpose) `safe`, `timelock` and `accessManager` against the run's output, and that the deployer's
key holds nothing (the script already checked; anyone can re-check from the chain).

## Pending

- **Vault settings** (`HouseVault.setMarkRules`, `setReleasePeriod`, from the vault branch): they will sit behind the
  timelock through the AccessManager, never PAUSER. Marked `VAULT-SETTINGS` in the code and the test.
- **SEC-11** (account tiers): the deploy will give tiers 3 to 7 tier 0's caps, so the guardian can only move an account
  to the default or a stricter tier. The tier feature is not on this branch yet.
