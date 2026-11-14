#!/usr/bin/env bash
# Whole-system check with the production keeper: local chain + contracts + mock Kraken + scripted traders,
# with keeper/src/main.mjs (not the test bot) publishing prices and executing, then the UI run.
# The dated market settles 20 s after expiry so the UI can show the expired state; epoch settlement is left to the UI here (the test clicks "Settle epoch"); the keeper does it in production.
# The keeper polls the mock's REST ticker; KEEPER_WS=1 streams from the mock's Kraken WS v2 ticker instead (REST
# stays its fallback), as the production keeper does from the exchanges.
#
#   frontend/e2e/with-keeper.sh            # from the repo root; needs anvil, forge build, npm ci in frontend + keeper
#   KEEPER_WS=1 frontend/e2e/with-keeper.sh
set -euo pipefail
cd "$(dirname "$0")/.."
LOGS=${LOGS:-e2e/out}
mkdir -p "$LOGS"
# Anvil's well-known development account #2, which the local deploy registers as the publisher. Local chain only.
BOT_KEY=0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a
# The keeper's set-up relay (docs/sign-to-trade.md) on RELAY_PORT: its key is a throwaway from a public label, topped
# up by anvil's development account #0 (the local deployer), as the deployer tops it up on testnet. Local chain only.
RELAY_PORT=${RELAY_PORT:-8646}
FUNDER_KEY=0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80
RELAYER_KEY=$(cd ../keeper && node -e 'const v = require("viem"); console.log(v.keccak256(v.toHex("dry-powder e2e relayer")))')

# Half the default volatility: market orders use a 0.5% slippage bound, and a jump through it leaves the order resting.
VOLATILITY=${VOLATILITY:-0.5} EXTERNAL_KEEPER=1 TRADERS=${TRADERS:-12} node e2e/stack.mjs > "$LOGS/stack.log" 2>&1 &
STACK=$!
cleanup() { kill "$KEEPER" "$STACK" 2>/dev/null || true; wait 2>/dev/null || true; }
KEEPER=0
trap cleanup EXIT
for _ in $(seq 1 60); do grep -q "ready:" "$LOGS/stack.log" && break; kill -0 "$STACK" 2>/dev/null || break; sleep 2; done
grep -q "ready:" "$LOGS/stack.log" || { cat "$LOGS/stack.log"; [ -n "${GITHUB_ACTIONS:-}" ] && grep -E "ERROR" "$LOGS/stack.log" | cut -c1-900 | sed 's/^/::error::/'; exit 1; }

KEEPER_WS_URL=""
if [ "${KEEPER_WS:-0}" = "1" ]; then KEEPER_WS_URL="ws://127.0.0.1:${KRAKEN_PORT:-8647}/v2"; fi
# The local engine accepts prices at most 3 s old (10 s on testnet) and the UI steps read live prices, so reader
# pushes keep a 5 bp threshold here (the keeper's default is 10 bp, for gas).
# Two addresses for the one local node, so the keeper runs its multi-endpoint transport (src/rpc.mjs) here too.
( cd ../keeper && DEPLOYMENT=../frontend/e2e/.state/addresses.json RPC_URL=http://127.0.0.1:${ANVIL_PORT:-8645} RPC_URLS=http://127.0.0.1:${ANVIL_PORT:-8645},http://localhost:${ANVIL_PORT:-8645} CHAIN_ID=31337 \
  KRAKEN_URL=http://127.0.0.1:${KRAKEN_PORT:-8647} KRAKEN_WS_URL=$KEEPER_WS_URL PUBLISHER_KEY=$BOT_KEY KEEPER_KEY=$BOT_KEY MIN_FEE_GWEI=2 STALE_FEED_MS=4000 \
  HEARTBEAT_SECONDS=60 MOVE_BPS=${KEEPER_MOVE_BPS:-5} SETTLE_EPOCHS=0 SETTLE_MARKET_DELAY_SECONDS=20 \
  SETUP_RELAY=1 COLLATERAL=test DEV=1 PORT=$RELAY_PORT RELAYER_KEY=$RELAYER_KEY FUNDER_KEY=$FUNDER_KEY exec node src/main.mjs ) > "$LOGS/keeper.log" 2>&1 &
KEEPER=$!
sleep 30
status=0
SETUP_RELAY_URL=http://127.0.0.1:$RELAY_PORT node e2e/run.mjs ${E2E_ONLY:-} 2>&1 | tee "$LOGS/run.log" || status=$?
# Block time against the wall clock (stack.mjs): after the deploy, any warning, and the last reading of the run. A
# chain clock that runs ahead shrinks every window the suite measures in block time.
grep -E "chain clock" "$LOGS/stack.log" | grep -E "after the deploy|WARNING|ERROR" | cut -c1-600 || true
grep -E "chain clock" "$LOGS/stack.log" | tail -1 | cut -c1-600 || true
if [ -n "${GITHUB_ACTIONS:-}" ]; then
  grep -E "WARNING chain clock" "$LOGS/stack.log" | head -1 | cut -c1-900 | sed 's/^/::warning::/' || true
  # Surface failures as annotations (readable from the API without the log archive).
  grep -E "FAIL|steps passed" "$LOGS/run.log" | cut -c1-900 | sed 's/^/::error::/' || true
  grep -E "\[error\]|failed" "$LOGS/keeper.log" | tail -5 | cut -c1-400 | sed 's/^/::warning::keeper /' || true
fi
[ "$status" -eq 0 ] || exit "$status"
# The SDK: a 5000x Turbo trade with a stop and an expiry, margin out, a referrer, a refused daily budget, an
# expired-order refund, a strategy and a registry listing, against the deployment's own contracts.
if [ -d ../sdk/node_modules ]; then (cd ../sdk && npm run build >/dev/null && RPC_URL=http://127.0.0.1:${ANVIL_PORT:-8645} node test/smoke.mjs 2>&1 | tail -60) || { [ -n "${GITHUB_ACTIONS:-}" ] && echo "::error::SDK smoke test failed"; exit 1; }; fi
# The MCP server, driven through a real MCP client from an agent account on the same chain.
if [ -d ../mcp/node_modules ]; then (cd ../mcp && RPC_URL=http://127.0.0.1:${ANVIL_PORT:-8645} KRAKEN_URL=http://127.0.0.1:${KRAKEN_PORT:-8647} node test/smoke.mjs 2>&1 | tail -40) || { [ -n "${GITHUB_ACTIONS:-}" ] && echo "::error::MCP smoke test failed"; exit 1; }; fi
# The last status line (the keeper also logs liquidations and gas warnings between them).
grep -q '"errors":{}' <(grep '\[status\]' "$LOGS/keeper.log" | tail -1) || echo "keeper reported errors: $(grep '\[status\]' "$LOGS/keeper.log" | tail -1 | cut -c1-600)"
# The keeper's own measure of its speed: crossing-to-execution [p50, p95, n] in ms, events per minute, price source.
echo "keeper speed: $(grep '\[status\]' "$LOGS/keeper.log" | tail -1 | grep -o '"latencyMs".*' | cut -c1-400)"
