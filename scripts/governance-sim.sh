#!/usr/bin/env bash
# The launch governance on a local anvil that carries Arc mainnet's chain id (5042): deploy with the hand-over, show
# that an owner call waits 48 h, that the Safe (PAUSER) trips the breaker at once but cannot lift it, and that exits
# still work while it is tripped. Then a mainnet dry run (no --broadcast) on a fresh chain reports the transaction
# count and gas.
#
# LOCAL ONLY. Nothing here touches a hosted network: anvil runs on 127.0.0.1 and the keys are anvil's public
# development keys. The real Safe v1.4.1 bytecode goes to its canonical addresses
# (contracts/test/fixtures/safe-v1.4.1); MockUSDC and MockPyth stand in at the USDC and Pyth Core addresses.
#
# Usage (from the repository root; heavy, so under the shared lock on small machines):
#   flock -o -w 7000 /home/claude/readiness/heavy.lock scripts/governance-sim.sh
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT/contracts"
export PATH="${FOUNDRY_BIN:-$HOME/.foundry/bin}:$PATH"
PORT="${SIM_PORT:-8547}"
RPC="http://127.0.0.1:$PORT"
CHAIN_ID=5042
MNEMONIC="test test test test test test test test test test test junk" # anvil's public development mnemonic
FIX=test/fixtures/safe-v1.4.1
PYTH_CORE=0x8250f4aF4B972684F7b336503E2D6dFeDeB1487a
ARC_USDC=0x3600000000000000000000000000000000000000
LOG="$(mktemp -d)"
ANVIL_PID=""
cleanup() { [ -n "$ANVIL_PID" ] && kill "$ANVIL_PID" 2>/dev/null || true; rm -rf "$LOG"; }
trap cleanup EXIT

key() { cast wallet private-key "$MNEMONIC" "$1"; }
addr() { cast wallet address --private-key "$(key "$1")"; }

DEPLOYER_KEY="$(key 0)"
export SIM_OWNER_KEY_1="$(key 1)" SIM_OWNER_KEY_2="$(key 2)" SIM_LP_KEY="$(key 5)" SIM_TRADER_KEY="$(key 6)"
OWNERS="$(addr 1),$(addr 2),$(addr 3)"
KEEPER="$(addr 4)"

start_chain() {
  [ -n "$ANVIL_PID" ] && kill "$ANVIL_PID" 2>/dev/null && wait "$ANVIL_PID" 2>/dev/null || true
  anvil --chain-id "$CHAIN_ID" --port "$PORT" --silent --block-time 1 --gas-limit 100000000 --code-size-limit 50000 &
  ANVIL_PID=$!
  for _ in $(seq 50); do cast chain-id --rpc-url "$RPC" >/dev/null 2>&1 && break; sleep 0.2; done
  setcode 0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67 "$(cat $FIX/SafeProxyFactory.runtime.hex)"
  setcode 0x29fcB43b46531BcA003ddC8FCB67FFE91900C762 "$(cat $FIX/SafeL2.runtime.hex)"
  setcode 0x41675C099F32341bf84BFc5382aF534df5C7461a "$(cat $FIX/Safe.runtime.hex)"
  setcode 0xfd0732Dc9E303f09fCEf3a7388Ad10A83459Ec99 "$(cat $FIX/CompatibilityFallbackHandler.runtime.hex)"
  setcode "$ARC_USDC" "$(forge inspect --offline test/mocks/MockUSDC.sol:MockUSDC deployedBytecode)"
  setcode "$PYTH_CORE" "$(forge inspect --offline lib/pyth-sdk-solidity/MockPyth.sol:MockPyth deployedBytecode)"
}
setcode() { cast rpc --rpc-url "$RPC" anvil_setCode "$1" "$2" >/dev/null; }

deploy_env() {
  env PYTH_ADDRESS="$PYTH_CORE" USDC_ADDRESS="$ARC_USDC" KEEPER_ADDRESS="$KEEPER" \
    SAFE_OWNERS="$OWNERS" SAFE_THRESHOLD=2 "$@"
}

step() { # step <name>: runs GovernanceSim.<name>() and prints its SIM lines
  forge script --offline script/GovernanceSim.s.sol:GovernanceSim --sig "$1()" --rpc-url "$RPC" --broadcast --slow \
    >"$LOG/$1.out" 2>&1 || { cat "$LOG/$1.out" >&2; why "$LOG/$1.out"; return 1; }
  grep -E "SIM " "$LOG/$1.out" | sed 's/^ */  /'
}
why() { # the trace of a transaction that failed on chain
  local h; h="$(grep -oE 'Transaction Failure: 0x[0-9a-f]{64}' "$1" | grep -oE '0x[0-9a-f]{64}' | tail -1)"
  [ -n "$h" ] && cast run --rpc-url "$RPC" "$h" 2>&1 | tail -25 >&2 || true
}
refused() { # refused <name>: the step must fail
  if forge script --offline script/GovernanceSim.s.sol:GovernanceSim --sig "$1()" --rpc-url "$RPC" --broadcast \
    >"$LOG/$1.out" 2>&1; then
    echo "  UNEXPECTED: $1 went through" >&2; exit 1
  fi
  echo "  refused, as it should be: $(grep -oE 'Revert\] [[:alnum:]_]+(\([^)]{0,80}\))?' "$LOG/$1.out" | head -1)"
}
warp() { cast rpc --rpc-url "$RPC" evm_increaseTime "$1" >/dev/null; sleep 2; }

forge build --offline script/Deploy.s.sol script/GovernanceSim.s.sol test/mocks/MockUSDC.sol >/dev/null

echo "== 1. Deploy with the hand-over (chain $CHAIN_ID, local)"
start_chain
deploy_env forge script --offline script/Deploy.s.sol:Deploy --rpc-url "$RPC" --private-key "$DEPLOYER_KEY" \
  --broadcast --slow >"$LOG/deploy.out" 2>&1 || { cat "$LOG/deploy.out" >&2; exit 1; }
grep -E "Safe \(multisig\)|Timelock|AccessManager|PerpEngine:|Guardian" "$LOG/deploy.out" | sed 's/^ */  /'
DEPLOYER="$(cast wallet address --private-key "$DEPLOYER_KEY")"
ENGINE="$(jq -r .perpEngine deployments/5042.json)"
TIMELOCK="$(jq -r .timelock deployments/5042.json)"
echo "  engine owner: $(cast call --rpc-url "$RPC" "$ENGINE" 'owner()(address)') (the AccessManager)"
echo "  deployer is a proposer: $(cast call --rpc-url "$RPC" "$TIMELOCK" 'hasRole(bytes32,address)(bool)' \
  "$(cast keccak PROPOSER_ROLE)" "$DEPLOYER")"
echo "  timelock delay (s): $(cast call --rpc-url "$RPC" "$TIMELOCK" 'getMinDelay()(uint256)')"

echo "== 2. A trader opens; the Safe schedules an owner call (base fee to 10 bp)"
step fund
step open
step schedule
echo "== 3. Executing it before 48 h"
refused execute
echo "== 4. 48 h later anyone executes it"
warp 172800
step execute
echo "== 5. The Safe (PAUSER) trips the breaker at once"
step trip
echo "== 6. The Safe cannot lift it (an owner call: 48 h through the timelock)"
refused safeUnpause
echo "== 7. New risk is refused while tripped"
refused openWhilePaused
echo "== 8. Exits still work while tripped"
step exits

echo "== 9. Mainnet dry run (no --broadcast) on a fresh local chain"
start_chain
deploy_env forge script --offline script/Deploy.s.sol:Deploy --rpc-url "$RPC" --private-key "$DEPLOYER_KEY" \
  >"$LOG/dry.out" 2>&1 || { cat "$LOG/dry.out" >&2; exit 1; }
RUN="broadcast/Deploy.s.sol/$CHAIN_ID/dry-run/run-latest.json"
echo "  transactions: $(jq '.transactions | length' "$RUN")"
grep -E "Estimated (total )?gas|Estimated amount required" "$LOG/dry.out" | sed 's/^ */  /'
echo "  nothing broadcast: deployer nonce $(cast nonce --rpc-url "$RPC" "$DEPLOYER")"
echo "== done"
