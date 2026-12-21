# 0201 The role map after the hand-over, and which Safes the deploy accepts (G6, SEC-11)

Status: accepted. Area: governance.

## Role map

Every privileged function of the deployed venue, who can call it after the hand-over (record 0200), and its bounds.
"Timelock" means: the Safe proposes, the change waits 48 h (172,800 s) in public, the Safe can cancel it meanwhile,
then anyone executes it. For the engine the timelock acts through the AccessManager
(`AccessManager.execute(engine, call)`), whose only admin it is.

| Contract | Function | Holder after hand-over | Bounds (enforced on chain) |
| --- | --- | --- | --- |
| PerpEngine | `pause` (the breaker) | **PAUSER = the Safe**, no delay; also the timelock if it grants itself PAUSER (a 48 h change) | Blocks opens, increases, margin removal, new and filled open orders. Never blocks closes, triggers, top-ups, liquidations, order cancels, claims or vault withdrawals |
| PerpEngine | `unpause` | Timelock | — |
| PerpEngine | `addMarket` | Timelock | at most 64 markets; leverage 1..10,000x; expiry in the future |
| PerpEngine | `setMarket` | Timelock | disabling only blocks new positions; leverage never above the top band |
| PerpEngine | `setMarketFeeMode` | Timelock | only with no open interest |
| PerpEngine | `setFeeParams` | Timelock | base ≤ 50 bp, skew ≤ 100 bp, funding rate ≤ 317,097,919,837 per second (`MAX_FUNDING_RATE_PER_SECOND`), execution fee ≤ 10 USDC |
| PerpEngine | `setRiskParams` | Timelock | price age 1..60 s, confidence ≤ 500 bp, OI/NAV 50%..1000%, min margin > 0 |
| PerpEngine | `setMaxProfitMultiple` | Timelock | 1..100x margin |
| PerpEngine | `setProfitShare`, `setReferralParams` | Timelock | each ≤ 50%; the house keeps ≥ 15% of a self-referred profit |
| PerpEngine | `setLeverageBands` | Timelock | ≤ 6 bands; liquidation 50%..90%; share up to 50%; hold ≤ 300 s; never looser band to band |
| PerpEngine | `setMaxPositionSize` | Timelock | applies to opens and increases only |
| PerpEngine | `setGuardian` | Timelock | — |
| PerpEngine | `setLeverageGuard`, `clearLeverageGuard` | **Guardian = the keeper key**, and the timelock | a cap below the market's maximum, ≥ 1x, ≤ 1 h per call; open positions untouched |
| PerpEngine | `transferOwnership`, `renounceOwnership` | Timelock | Ownable2Step: a new owner must accept |
| PerpEngineExt | own `owner` slot (never used: the engine's owner rules through delegatecall) | Timelock | — |
| PrizeDistributor | `publishResults`, `closeSeason`, ownership | Timelock | results once per season, within what was funded |
| AccessManager | every admin function (roles, function roles, target closing) | Timelock (ADMIN) | the Safe cannot widen or hand on PAUSER |
| TimelockController | `updateDelay`, `grantRole`, `revokeRole` | The timelock itself (so: 48 h) | — |
| TimelockController | `schedule*`, `cancel` | The Safe (PROPOSER, CANCELLER) | delay ≥ 48 h |
| TimelockController | `execute*` | Anyone | only a ready operation |
| Safe | owners, threshold, modules, guard | The Safe's own owners (threshold) | ≥ 3 owners, threshold ≥ 2 at deploy |
| PublisherOracle (test chains only) | `setPublisher`, ownership | Timelock, when the hand-over runs on a test chain | refused off test chains |
| HouseVault, RewardToken, PythOracle, EngineLens, AgentAccountFactory, TrailingStops, TwapOrders, Strategies, AgentRegistry | — | no owner: nothing to hand over | — |
| **Pending** HouseVault `setMarkRules`, `setReleasePeriod` (vault branch) | — | Timelock via the AccessManager (`onlyOwner` there is the engine's owner, which is the manager); never PAUSER | as that branch bounds them. Marked `VAULT-SETTINGS` in `GovernanceHandover.sol` and `LaunchGovernance.t.sol` |

The deployer ends with nothing: no ownership, no timelock role, no manager role, not the guardian (refused off test
chains). The only plain key with a role is the keeper's guardian role, which can only tighten.

## Exits under the breaker

"No pause or brake may stop a close, a liquidation or a withdrawal" holds: `pause` leaves closes, triggers, top-ups,
liquidations, order cancels, `claim` of parked payments and every vault withdrawal working
(`test_breakerNeverStopsAnExit`, and step 8 of `scripts/governance-sim.sh`). It does block `removeMargin`, which
raises a position's leverage (new risk) rather than exiting it; a trader leaves with a close, which always works.
The guardian's cap applies to opens and increases only.

## SEC-11 (pending)

Rule: the deploy gives account tiers 3 to 7 tier 0's caps, so the guardian can only move an account to the default or
a stricter tier. The account-tier feature is not on this branch's base (`readiness/main-hotfixes`), so there is
nothing to set yet; the rule is noted in `Deploy.s.sol`'s header and here, and lands with the tier feature, with a
test that the guardian cannot move an account to a looser tier.

## Choice: which Safe the deploy accepts

A. **Both Safe v1.4.1 singletons (SafeL2, the default, and Safe), each pinned by address and code hash, each only at
   its own deterministic address.** The Safe is created there if absent, accepted if present and still clean.
B. **SafeL2 only.** One fewer case; the non-L2 singleton emits fewer events and is not what Safe's tools deploy on
   chains like Arc, so nothing is lost day to day.
C. **Any Safe whose owners and threshold match** (the previous script's `SAFE_ADDRESS`). Simple, but a look-alike Safe
   with a hidden module, guard, extra fallback handler or a different singleton would pass.

| Criterion | A | B | C |
| --- | --- | --- | --- |
| Trader safety | 5 | 5 | 3 |
| Vault solvency | 5 | 5 | 3 |
| Fairness | 5 | 5 | 5 |
| Trust and resilience | 5 | 4 | 2 |
| Compliance and responsible design | 5 | 5 | 4 |
| Simplicity | 3 | 4 | 5 |
| **Total** | **28** | 27 | 22 |

Chosen: A. Runner-up: B. Both singletons are the same audited code (SafeL2 only adds events); accepting both costs
one pinned hash and lets the owners use either without weakening any check. SafeL2 is the default because its events
make every Safe transaction visible to indexers and monitoring.

What the deploy checks before broadcasting anything:

- `SAFE_OWNERS` (≥ 3, no zero, sentinel or duplicate; a set, so order does not matter) and `SAFE_THRESHOLD` (2..owners);
  required off test chains (5042002 and 31337 are the test chains).
- The factory, singleton and fallback handler have the canonical v1.4.1 code hashes.
- The Safe's address is the one a clean setup gives: sorted owners, threshold, no module call, the canonical fallback
  handler, no payment, salt `keccak256("dry-powder/governance/safe/v1")`, the pinned factory and singleton. A
  `SAFE_ADDRESS` other than that is refused (a look-alike with a hidden module lives at another address).
- A Safe already at that address was created clean, but its owners could have changed it since, so it must still be:
  proxy code hash `0xd7d408eb…fb4c`, singleton in slot 0, threshold, owners as a set, no module, no guard, the
  canonical fallback handler.
- On chain 5042: `PYTH_ADDRESS` is Pyth Core `0x8250f4aF4B972684F7b336503E2D6dFeDeB1487a` (owner to confirm,
  `docs/mainnet/values-to-confirm.md`). Off test chains: `USDC_ADDRESS` and `KEEPER_ADDRESS` explicit, the keeper not
  the deployer, no publisher oracle, no test collateral, no `OWNER_ADDRESS`, the hand-over on. `KEEPER_ADDRESS=0` is
  refused everywhere.
