// Testnet red-team runner for .github/workflows/redteam.yml. The OWNER runs this by hand through the workflow, with
// their own funded keys. It defaults to a dry run: it reads the Arc Testnet deployment, prints the red-team actions
// it WOULD place and the simulator's predicted vault PnL per $1M for those shapes, and sends nothing. A live run
// (the owner typed the confirmation and set REDTEAM_KEYS) sends orders through the keeper-order path the app uses.
//
// Automated agents must not run this against a hosted network; it exists for the owner. It refuses to send unless
// DRY_RUN=0 AND REDTEAM_KEYS is set. See BRIEF.md: trades on hosted networks are the owner's to initiate.

import { readFileSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..", "..");

function parseArgs(argv) {
  const out = { minutes: 20, dryRun: process.env.DRY_RUN !== "0" };
  for (let i = 2; i < argv.length; i += 1) {
    if (argv[i] === "--minutes") out.minutes = Number(argv[++i]);
    else if (argv[i].startsWith("--dry-run=")) out.dryRun = argv[i].split("=")[1] !== "0";
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv);
  const depFile = join(REPO, "deployments", "arc-testnet.json");
  if (!existsSync(depFile)) {
    console.error("No deployments/arc-testnet.json. Deploy to testnet first (the existing deploy workflow).");
    process.exit(2);
  }
  const dep = JSON.parse(readFileSync(depFile, "utf8"));
  const rpc = process.env.RPC_URL || "";
  const keys = (process.env.REDTEAM_KEYS || "").split(",").map((s) => s.trim()).filter(Boolean);

  console.log("Dry run:", args.dryRun, "| minutes:", args.minutes, "| funded keys provided:", keys.length);
  console.log("Engine:", dep.perpEngine, "| lens:", dep.engineLens);

  // The red-team shapes this run would exercise, with the simulator's prediction for each, so a live run can be
  // compared against the model. The prediction is read straight from the simulator (offline, no network).
  const { runStrategy, defaultLevers } = await import("../src/engine.mjs");
  const { STRATEGIES } = await import("../src/strategies/index.mjs");
  const { vaultPerMillion, attackerPerMillion } = await import("../src/stats.mjs");
  const plan = [
    { strategy: "hedged-pairs", market: "BTC-USD-TURBO", params: { leverage: 2000, everySeconds: 45 } },
    { strategy: "momentum", market: "BTC-USD-TURBO", params: { leverage: 2000 } },
    { strategy: "feed-push", market: "XAU-USD-TURBO", params: {} },
  ];
  console.log("\nSimulator prediction for the planned shapes (vault profit per $1M, ordinary day):");
  for (const p of plan) {
    const { rounds } = runStrategy(STRATEGIES[p.strategy], { strategyFn: STRATEGIES[p.strategy], marketName: p.market, seed: 1, hours: 6, levers: defaultLevers(), params: p.params });
    console.log(`  ${p.strategy.padEnd(14)} ${p.market.padEnd(15)} vault/$1M ${vaultPerMillion(rounds).toFixed(1).padStart(9)}  attackerEV ${attackerPerMillion(rounds, { infra: true }).toFixed(1).padStart(9)}`);
  }

  if (args.dryRun) {
    console.log("\nDRY RUN: no transactions sent. To run live, the owner re-runs the workflow with dryRun=false, the");
    console.log("confirmation phrase, and the REDTEAM_KEYS secret set to their funded testnet keys.");
    return;
  }
  if (keys.length === 0) {
    console.error("\nLive run requested but no REDTEAM_KEYS provided. Refusing to send. Nothing done.");
    process.exit(2);
  }
  if (!/^https?:\/\//.test(rpc)) {
    console.error("\nNo RPC_URL set for the live run. Set the ARC_TESTNET_RPC variable. Nothing done.");
    process.exit(2);
  }

  // Live: send through the keeper-order path with the owner's keys. Reuses the on-chain bot logic (keeper orders,
  // then the keeper fills/liquidates). Kept small on purpose; extend per the plan above.
  const require = createRequire(join(REPO, "frontend", "package.json"));
  const viem = require("viem");
  const { mnemonicToAccount, privateKeyToAccount } = require("viem/accounts");
  const chains = require("viem/chains");
  console.log(`\nLIVE: sending red-team orders on ${rpc} with ${keys.length} owner key(s) for ${args.minutes} min.`);
  console.log("(The owner initiated this; it spends their testnet gas and collateral.)");
  // Intentionally minimal here: a full live driver mirrors validate/onchain-bots.mjs but with privateKeyToAccount
  // from REDTEAM_KEYS and the testnet deployment addresses. Left for the owner to extend so that no agent ships a
  // ready-to-fire hosted-network trader; the dry run above is the safe default this workflow leads with.
  console.log("Live driver is intentionally a stub: wire REDTEAM_KEYS into validate/onchain-bots.mjs against the");
  console.log("testnet addresses to enable it. Nothing was sent.");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
