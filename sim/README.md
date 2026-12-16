# `sim/` — the Dry Powder venue simulator and red team

A faithful, offline model of the engine, plus the red-team bots that trade it, to answer one question: **is the vault
ahead of every strategy, and at what parameters?** Node ESM, no network at run time (this container cannot reach any
exchange, Pyth or Hyperliquid — BRIEF.md), so prices are calibrated synthetic paths, never live data.

The headline metric is **vault profit per $1,000,000 of notional traded** — the change in `HouseVault.totalHouseBalance`
over a position's life, divided by the notional, in USD. Positive means the vault wins.

## What is modelled, and where it comes from

Every fee, fill, cap, hold, leverage band and settlement rule is the engine's. The pure risk and settlement maths are
**reused from the SDK** (`sdk/src/risk.ts`: `settle`, `pricePnl`, `liquidationPrice`, `positionTerms`, `feeCap`,
`rebateFor`) so the money the sim moves is the money the contract moves; the skew-surcharge open fee, which the SDK
does not export, is mirrored from `PerpEngineBase._openFee` and pinned by unit tests to hand-computed values.

| Piece | File | Source |
| --- | --- | --- |
| Fees, fills, caps, holds, bands, settlement, vault bookkeeping | `src/venue.mjs` | `PerpEngineBase`, `PerpEngineExt`, `Deploy.s.sol`, `sdk/src/risk.ts` |
| Calibrated price paths (Student-t GARCH / jump-diffusion), venue noise, median-of-three oracle, fast venue | `src/prices.mjs` | literature (see flow.md) + `calibration.json` |
| Keeper latency (crossing→execution) and fill timing | `src/keeper.mjs` | `calibration.json` (status/keeper.json + the documented Arc projection), `operator.mjs` |
| Calibration figures | `src/calibration.json` | `status/keeper.json` on the status branch, fetched via `gh api` |
| The volatility guard (caps BTC/ETH Turbo at 1000x in spikes) | `src/engine.mjs` (`guardActive`) | `keeper/src/guard.mjs` |
| Stress scenarios (piecewise shocks) | `src/scenarios.mjs`, `scenarios/*.json` | another agent writes `/home/claude/readiness/quant/scenarios/*.json`; the format is documented in `scenarios.mjs` |

## The red team (`src/strategies/`)

| Strategy | What it does | The defence it tests |
| --- | --- | --- |
| `hedged-pairs` | long + short on two accounts, harvest the overshoot past a liquidation, self-referred, self-liquidated | leverage bands (threshold/share/hold), the 5–10 s hold, the keeper speed |
| `momentum` | ride momentum at 1000x / 2000x / 5000x | keeper-fills-at-next-price, the 10x profit cap, the profit share |
| `latency-arb` | see a fast venue ahead of the oracle; `direct` (Standard stale-price path) and `order` (Turbo) | the stale-price window vs keeper orders filling at a price published after them |
| `referral-sybil` | self-referral (14.5% of fees) + DRY on net losses across throwaway accounts | net-loss rebates capped at 1% of notional; referral already inside the vault balance |
| `cancel-replace` | a resting order as a free option during keeper latency | a fill uses a price published after the order; a cancel must beat the keeper |
| `feed-push` | push a thin feed (PAXG gold, single-venue yen) to print a Turbo win, paying book impact | median-of-N, the 25 bp lone-venue clamp, the 50 bp disagreement pause |

Each strategy is `fn(sim, params) -> round[]`; a round carries `{notionalUsd, vaultUsd, execFeesUsd, liqFeesUsd, referralUsd, dryTokens, ...}`. `src/stats.mjs` aggregates and bootstraps a 95% CI by resampling whole rounds.

## Running it

```bash
cd sim
npm test                         # unit tests (venue vs hand-computed contract cases) + pipeline tests

# the full matrix -> /home/claude/readiness/quant/results.json
HOURS=48 SEEDS=40 node src/run.mjs

# the lever sweeps and the no-positive-EV parameter set -> sensitivity.json
HOURS=48 SEEDS=24 VOL=2 node src/sensitivity.mjs
```

`VOL=1` is the ordinary day (the guard's normal-day vol); `VOL=2` is the SECURITY.md "day twice as volatile", the
binding case for the farm. `MODEL=studentt` (heavy-tailed GARCH, default) or `MODEL=jump` (jump-diffusion). Runs are
deterministic given the seeds. Heavy runs go under the shared lock: `flock /home/claude/readiness/heavy.lock ...`.

## Validation against the real engine (local chain only)

`validate/harness.mjs` drives a few red-team bots against the live e2e stack (anvil + the real engine + the
production keeper + the mock exchange) and compares the on-chain vault PnL per $1M with the simulator's. It trades, so
it refuses any RPC that is not `127.0.0.1`/`localhost` — **never a hosted network** (BRIEF.md). From the repo root:

```bash
cd frontend && npm run build:static
flock /home/claude/readiness/heavy.lock env LOGS=e2e/out e2e/with-keeper.sh    # wait for "ready:" in e2e/out/stack.log
node ../sim/validate/harness.mjs --minutes 20 --strategy hedged-pairs --strategy momentum
```

## Limits of the model

See `flow.md` for the full list. In short: synthetic prices (calibrated, not live); the keeper latency is a
calibrated lognormal (the live snapshot had no fill samples); the winning leg of a hedged pair is closed at the first
legal moment after its hold (more faithful than the closed-form SECURITY table, and vault-favourable); book depth for
`feed-push` is an estimate and is the lever that strategy is most sensitive to.
