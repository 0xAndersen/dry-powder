#!/usr/bin/env node
// Writes the static bundle's config.json from a deployment file (deployments/arc-testnet.json).
//   node scripts/config-from-deployment.mjs ../deployments/arc-testnet.json out/config.json
import { readFileSync, writeFileSync } from "node:fs";

const [src = "../deployments/arc-testnet.json", dest = "out/config.json"] = process.argv.slice(2);
const d = JSON.parse(readFileSync(src, "utf8"));
const config = {
  perpEngineAddress: d.engine,
  engineLensAddress: d.lens,
  houseVaultAddress: d.vault,
  rewardTokenAddress: d.token,
  usdcAddress: d.usdc,
  ...(d.agentFactory ? { agentFactoryAddress: d.agentFactory } : {}),
  ...(d.trailingStops ? { trailingStopsAddress: d.trailingStops } : {}),
  ...(d.twapOrders ? { twapOrdersAddress: d.twapOrders } : {}),
  ...(d.strategies ? { strategiesAddress: d.strategies } : {}),
  ...(d.agentRegistry ? { agentRegistryAddress: d.agentRegistry } : {}),
  ...(d.prizeDistributor ? { prizeDistributorAddress: d.prizeDistributor } : {}),
  rpcUrl: d.rpcUrl,
  chainId: d.chainId,
  oracleMode: "publisher",
  collateralSymbol: d.collateral === "test" ? "tUSDC" : "USDC",
  collateralIsTest: d.collateral === "test",
  krakenUrl: "https://api.kraken.com",
  explorerUrl: d.explorerUrl,
  ...(d.deployedAt ? { deployedAt: d.deployedAt } : {}),
  // Optional services a deployment can name: the push relay (ops/relay) and where season results are published.
  ...(d.pushRelayUrl ? { pushRelayUrl: d.pushRelayUrl } : {}),
  ...(d.prizesUrl ? { prizesUrl: d.prizesUrl } : {}),
  // Card payments (docs/card-payments.md): the session server (ops/onramp-session) and Ramp's publishable key.
  ...(d.onrampSessionUrl ? { onrampSessionUrl: d.onrampSessionUrl } : {}),
  ...(d.rampHostApiKey ? { rampHostApiKey: d.rampHostApiKey } : {}),
  // The one-signature set-up relay (ops/setup-relay, docs/sign-to-trade.md); without it the app asks the hosted keeper.
  ...(d.setupRelayUrl ? { setupRelayUrl: d.setupRelayUrl } : {}),
};
writeFileSync(dest, JSON.stringify(config, null, 2) + "\n");
console.log(`wrote ${dest}`);
