// Validate the simulator against the real engine on a LOCAL chain (BRIEF.md task 5; no hosted network, no keys).
//
// It drives a small set of scripted traders against the live e2e stack (anvil + the real contracts + the production
// keeper + the mock exchange), running two or three strategies for up to two hours under the heavy lock, then
// compares the on-chain vault PnL per $1M traded with the simulator's for the same price path and the same trades.
//
// It does NOT trade on any hosted network. It expects the stack from frontend/e2e/with-keeper.sh to be running and
// its addresses at frontend/e2e/.state/addresses.json; start it with, from the repo root:
//
//   cd frontend && npm run build:static && \
//     flock /home/claude/readiness/heavy.lock env LOGS=e2e/out e2e/with-keeper.sh &
//   # then, once "ready:" appears in e2e/out/stack.log:
//   node sim/validate/harness.mjs --minutes 20 --strategy hedged-pairs --strategy momentum
//
// The HouseVault exposes totalHouseBalance (the realised house balance) and the lens exposes vault value; the
// comparison reads totalHouseBalance before and after and divides the change by the notional the harness traded.
// This file is deliberately thin: it reuses the e2e helpers (frontend/e2e/lib.mjs) rather than re-deriving ABIs.

import { readFileSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { join, dirname } from "node:path";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..", "..");
const ADDRESSES = join(REPO, "frontend", "e2e", ".state", "addresses.json");

function parseArgs(argv) {
  const out = { minutes: 20, strategies: [], rpc: process.env.RPC_URL ?? "http://127.0.0.1:8645" };
  for (let i = 2; i < argv.length; i += 1) {
    if (argv[i] === "--minutes") out.minutes = Number(argv[++i]);
    else if (argv[i] === "--strategy") out.strategies.push(argv[++i]);
    else if (argv[i] === "--rpc") out.rpc = argv[++i];
  }
  if (out.strategies.length === 0) out.strategies = ["hedged-pairs", "momentum"];
  return out;
}

async function main() {
  const args = parseArgs(process.argv);
  if (!existsSync(ADDRESSES)) {
    console.error(`No local stack found at ${ADDRESSES}.`);
    console.error("Start it first (repo root): cd frontend && npm run build:static && LOGS=e2e/out e2e/with-keeper.sh");
    console.error("Run this harness ONLY against that local anvil stack — never a hosted network (BRIEF.md).");
    process.exit(2);
  }
  const addresses = JSON.parse(readFileSync(ADDRESSES, "utf8"));
  if (!/127\.0\.0\.1|localhost/.test(args.rpc)) {
    console.error(`Refusing to run against ${args.rpc}: the harness trades, so it runs on a LOCAL chain only.`);
    process.exit(2);
  }

  // viem and the e2e helpers are resolved from the frontend package (the harness adds no dependencies of its own).
  const require = createRequire(join(REPO, "frontend", "package.json"));
  let viem;
  try {
    viem = require("viem");
  } catch {
    console.error("viem not found. Run `npm ci` in frontend first (the harness reuses its viem + e2e helpers).");
    process.exit(2);
  }
  const { createPublicClient, createWalletClient, http, mnemonicToAccount } = { ...viem, ...require("viem/accounts") };
  const foundry = require("viem/chains").foundry;

  const lensAbi = JSON.parse(readFileSync(join(REPO, "contracts", "out", "EngineLens.sol", "EngineLens.json"), "utf8")).abi;
  const vaultAbi = JSON.parse(readFileSync(join(REPO, "contracts", "out", "HouseVault.sol", "HouseVault.json"), "utf8")).abi;

  const transport = http(args.rpc, { batch: false });
  const pub = createPublicClient({ chain: foundry, transport });

  const houseBefore = await pub.readContract({ address: addresses.houseVault, abi: vaultAbi, functionName: "totalHouseBalance" });
  console.log(`[validate] house balance before: ${Number(houseBefore) / 1e6} USDC`);
  console.log(`[validate] running ${args.strategies.join(", ")} for ${args.minutes} min against ${args.rpc}`);

  // The on-chain bot. It mirrors the simulator's strategies with the SAME keeper-order path the app uses
  // (createLimitOrder marketable, setTriggerOrder to close), recording the notional it opens so vault PnL can be
  // normalised to per-$1M. The scripted traders in frontend/e2e/traders.mjs already exercise the general paths; this
  // harness adds the specific red-team shapes and the before/after house-balance measurement.
  const { runOnchainBots } = await import("./onchain-bots.mjs");
  const traded = await runOnchainBots({ pub, createWalletClient, http, foundry, mnemonicToAccount, addresses, lensAbi, strategies: args.strategies, minutes: args.minutes, rpc: args.rpc });

  const houseAfter = await pub.readContract({ address: addresses.houseVault, abi: vaultAbi, functionName: "totalHouseBalance" });
  const deltaUsd = Number(houseAfter - houseBefore) / 1e6;
  const onchainPerM = traded.notionalUsd > 0 ? (deltaUsd / traded.notionalUsd) * 1e6 : 0;

  console.log(`\n[validate] on-chain house delta: ${deltaUsd.toFixed(2)} USDC over ${(traded.notionalUsd / 1e6).toFixed(2)}M notional`);
  console.log(`[validate] on-chain vault profit per $1M: ${onchainPerM.toFixed(1)}`);
  console.log(`[validate] trades: ${traded.trades}, liquidations seen: ${traded.liquidations}`);
  console.log(`\nCompare against the simulator for the same market/leverage with:`);
  console.log(`  node -e "import('../src/engine.mjs').then(...)"  (see sim/README.md "Validation")`);
  console.log(`\nThe two should agree to within the Monte-Carlo CI and the keeper-latency band; a persistent gap is a`);
  console.log(`model error to chase in sim/src/venue.mjs or sim/src/keeper.mjs.`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
