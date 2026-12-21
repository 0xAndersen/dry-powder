// Practice and Live in config.json: the two shapes, URL overrides on Practice only, a live deployment that cannot be
// used leaves Live locked without stopping Practice, and the LIVE_ environment variables of the server build.
// Run from frontend/ with: node --test test/networks.test.mjs   (Node 22.18+ strips the TypeScript types on import)
import assert from "node:assert/strict";
import test from "node:test";
import { rawFromQuery, rawNetworksFromEnv, rawNetworksFromJson, readNetworks } from "../src/lib/config.ts";

const A = (n) => `0x${String(n).repeat(40)}`;
const deployment = (n, extra = {}) => ({
  perpEngineAddress: A(n),
  engineLensAddress: A(n + 1),
  houseVaultAddress: A(n + 2),
  rewardTokenAddress: A(n + 3),
  ...extra,
});
const practiceFile = deployment(1, { chainId: 5042002, rpcUrl: "https://rpc.testnet.arc.io", collateralSymbol: "tUSDC", collateralIsTest: true });
const liveFile = deployment(5, { chainId: 5042, rpcUrl: "https://rpc.mainnet.arc.io", collateralSymbol: "USDC", collateralIsTest: false });

// `review` reads the address as a review build would (NEXT_PUBLIC_URL_OVERRIDES=1); the default is a normal build.
const read = (json, search = "", review = false) => readNetworks(rawNetworksFromJson(json), rawFromQuery(new URLSearchParams(search), review));

test("today's flat config.json is the practice deployment, with Live locked", () => {
  const r = read(practiceFile);
  assert.equal(r.ok, true);
  assert.equal(r.networks.practice.network, "practice");
  assert.equal(r.networks.practice.chainId, 5042002);
  assert.equal(r.networks.practice.collateralSymbol, "tUSDC");
  assert.equal(r.networks.live, null);
  assert.deepEqual(r.networks.liveProblems, []);
});

test("networks.practice alone reads like the flat file", () => {
  const flat = read(practiceFile);
  const nested = read({ networks: { practice: practiceFile }, pushRelayUrl: "https://push.example" });
  assert.equal(nested.ok, true);
  assert.deepEqual(nested.networks.practice, flat.networks.practice);
  assert.equal(nested.networks.live, null);
});

test("both networks: Live gets Arc mainnet defaults where the file is silent", () => {
  const r = read({ networks: { practice: practiceFile, live: deployment(5) } });
  assert.equal(r.ok, true);
  const live = r.networks.live;
  assert.ok(live);
  assert.equal(live.network, "live");
  assert.equal(live.chainId, 5042);
  assert.equal(live.rpcUrl, "https://rpc.mainnet.arc.io");
  assert.equal(live.explorerUrl, "https://explorer.arc.io");
  assert.equal(live.collateralIsTest, false);
  assert.equal(live.perpEngine.toLowerCase(), A(5));
  // Practice keeps the testnet defaults.
  assert.equal(r.networks.practice.explorerUrl, "https://explorer.testnet.arc.io");
});

test("the set-up relay and card payments are per network; Live has no set-up relay for now", () => {
  const r = read({
    networks: {
      practice: { ...practiceFile, setupRelayUrl: "https://relay.example", onrampSessionUrl: "https://onramp.example/practice" },
      live: { ...liveFile, setupRelayUrl: "https://relay.example", onrampSessionUrl: "https://onramp.example/live" },
    },
  });
  assert.equal(r.ok, true);
  assert.equal(r.networks.practice.setupRelayUrl, "https://relay.example");
  assert.equal(r.networks.live.setupRelayUrl, null);
  assert.equal(r.networks.practice.onrampSessionUrl, "https://onramp.example/practice");
  assert.equal(r.networks.live.onrampSessionUrl, "https://onramp.example/live");
  // Never from the page's URL.
  const query = read({ networks: { practice: practiceFile } }, "relay=https://evil.example&setupRelayUrl=https://evil.example");
  assert.equal(query.networks.practice.setupRelayUrl, null);
});

test("a normal build ignores every URL override", () => {
  const search = `engine=${A(9)}&lens=${A(8)}&rpc=https://example.org/rpc&chain=1&hermes=https://evil.example&collateral=${A(7)}`;
  const r = read({ networks: { practice: practiceFile, live: liveFile } }, search);
  assert.equal(r.ok, true);
  assert.equal(r.networks.practice.perpEngine.toLowerCase(), A(1));
  assert.equal(r.networks.practice.rpcUrl, "https://rpc.testnet.arc.io");
  assert.deepEqual(r.networks.practice.overrides, []);
  assert.deepEqual(rawFromQuery(new URLSearchParams(search)), { raw: {}, used: [] });
});

test("a review build takes contract addresses only, never the chain, RPC, collateral or price sources", () => {
  const search = `engine=${A(9)}&rpc=https://example.org/rpc&chain=1&mode=pyth&hermes=https://evil.example&kraken=https://evil.example&explorer=https://evil.example&collateral=${A(7)}&symbol=xUSD&test=true`;
  const { raw, used } = rawFromQuery(new URLSearchParams(search), true);
  assert.deepEqual(used, ["engine"]);
  assert.deepEqual(Object.keys(raw), ["PERP_ENGINE_ADDRESS"]);
});

test("in a review build URL overrides change Practice and never Live", () => {
  const r = read({ networks: { practice: practiceFile, live: liveFile } }, `engine=${A(9)}&rpc=https://example.org/rpc`, true);
  assert.equal(r.ok, true);
  assert.equal(r.networks.practice.perpEngine.toLowerCase(), A(9));
  assert.equal(r.networks.practice.rpcUrl, "https://rpc.testnet.arc.io");
  assert.deepEqual(r.networks.practice.overrides, ["engine"]);
  assert.equal(r.networks.live.perpEngine.toLowerCase(), A(5));
  assert.equal(r.networks.live.rpcUrl, "https://rpc.mainnet.arc.io");
  assert.deepEqual(r.networks.live.overrides, []);
});

test("a live deployment that cannot be used locks Live and keeps Practice running", () => {
  const broken = read({ networks: { practice: practiceFile, live: { ...liveFile, perpEngineAddress: "0x1234" } } });
  assert.equal(broken.ok, true);
  assert.equal(broken.networks.live, null);
  assert.match(broken.networks.liveProblems.join(" "), /^live: PERP_ENGINE_ADDRESS is not a valid address/);

  const sameChain = read({ networks: { practice: practiceFile, live: { ...liveFile, chainId: 5042002 } } });
  assert.equal(sameChain.networks.live, null);
  assert.match(sameChain.networks.liveProblems.join(" "), /practice chain/);

  const testMoney = read({ networks: { practice: practiceFile, live: { ...liveFile, collateralIsTest: true } } });
  assert.equal(testMoney.networks.live, null);
  assert.match(testMoney.networks.liveProblems.join(" "), /real USDC only/);
});

test("a broken Practice stops the app, and says which network", () => {
  const r = read({ networks: { practice: { ...practiceFile, engineLensAddress: "nope" }, live: liveFile } });
  assert.equal(r.ok, false);
  assert.match(r.problems.join(" "), /^practice: ENGINE_LENS_ADDRESS is not a valid address/);

  const missing = read({ networks: { live: liveFile } });
  assert.equal(missing.ok, false);
  assert.match(missing.problems[0], /networks\.practice" is missing/);

  const unknown = read({ networks: { practice: practiceFile, mainnet: liveFile } });
  assert.equal(unknown.ok, false);
  assert.match(unknown.problems.join(" "), /unknown entries \(mainnet\)/);

  const notObject = read({ networks: [practiceFile] });
  assert.equal(notObject.ok, false);
});

test("networks.live set to null is the same as no live deployment", () => {
  const r = read({ networks: { practice: practiceFile, live: null } });
  assert.equal(r.ok, true);
  assert.equal(r.networks.live, null);
  assert.deepEqual(r.networks.liveProblems, []);
});

test("server builds: LIVE_-prefixed variables name the live deployment", () => {
  const env = {
    PERP_ENGINE_ADDRESS: A(1),
    ENGINE_LENS_ADDRESS: A(2),
    HOUSE_VAULT_ADDRESS: A(3),
    REWARD_TOKEN_ADDRESS: A(4),
    COLLATERAL_IS_TEST: "true",
  };
  const practiceOnly = readNetworks(rawNetworksFromEnv(env));
  assert.equal(practiceOnly.ok, true);
  assert.equal(practiceOnly.networks.live, null);

  const both = readNetworks(
    rawNetworksFromEnv({ ...env, LIVE_PERP_ENGINE_ADDRESS: A(5), LIVE_ENGINE_LENS_ADDRESS: A(6), LIVE_HOUSE_VAULT_ADDRESS: A(7), LIVE_REWARD_TOKEN_ADDRESS: A(8) }),
  );
  assert.equal(both.ok, true);
  assert.equal(both.networks.live.chainId, 5042);
  assert.equal(both.networks.live.houseVault.toLowerCase(), A(7));
  assert.equal(both.networks.practice.collateralIsTest, true);
});
