#!/usr/bin/env node
// Writes the static bundle's config.json from the deployment files, in the Practice and Live shape:
//   { "networks": { "practice": { …Arc Testnet… }, "live": { …Arc mainnet… } }, "pushRelayUrl": …, "prizesUrl": … }
//
//   node scripts/config-from-deployment.mjs ../deployments/arc-testnet.json out/config.json [../deployments/arc-mainnet.json]
//
// Practice comes from the first file. Live comes from the third argument or, without one, from arc-mainnet.json next
// to the first file when it exists; with neither there is no "live" entry and the app shows Live as locked.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const [src = "../deployments/arc-testnet.json", dest = "out/config.json", liveArg] = process.argv.slice(2);

/** One deployment file as the app's settings for that network. */
function networkFrom(d) {
  return {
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
    oracleMode: d.oracleMode ?? "publisher",
    collateralSymbol: d.collateral === "test" ? "tUSDC" : "USDC",
    collateralIsTest: d.collateral === "test",
    krakenUrl: "https://api.kraken.com",
    explorerUrl: d.explorerUrl,
    ...(d.deployedAt ? { deployedAt: d.deployedAt } : {}),
    // Card payments (docs/card-payments.md): the deployment's session server (ops/onramp-session) and Ramp's
    // publishable key. Per network: Practice's card tab offers the practice deposit, Live's real purchases.
    ...(d.onrampSessionUrl ? { onrampSessionUrl: d.onrampSessionUrl } : {}),
    ...(d.rampHostApiKey ? { rampHostApiKey: d.rampHostApiKey } : {}),
    // The one-signature set-up relay (ops/setup-relay, docs/sign-to-trade.md); without it Practice asks the hosted
    // keeper. Live has none for now (the app ignores one there).
    ...(d.setupRelayUrl ? { setupRelayUrl: d.setupRelayUrl } : {}),
  };
}

const practice = JSON.parse(readFileSync(src, "utf8"));
const livePath = liveArg ?? join(dirname(src), "arc-mainnet.json");
const live = existsSync(livePath) ? JSON.parse(readFileSync(livePath, "utf8")) : null;
if (live && live.collateral === "test") {
  console.error(`${livePath} uses test collateral: Live is for real USDC only.`);
  process.exit(1);
}

const config = {
  networks: {
    practice: networkFrom(practice),
    ...(live ? { live: networkFrom(live) } : {}),
  },
  // Optional services for the app as a whole: the push relay (ops/relay) and where season results are published.
  ...(practice.pushRelayUrl ? { pushRelayUrl: practice.pushRelayUrl } : {}),
  ...(practice.prizesUrl ? { prizesUrl: practice.prizesUrl } : {}),
};
writeFileSync(dest, JSON.stringify(config, null, 2) + "\n");
console.log(`wrote ${dest} (practice: chain ${practice.chainId}${live ? `; live: chain ${live.chainId}` : "; no live deployment yet"})`);
