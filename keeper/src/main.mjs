#!/usr/bin/env node
// Dry Powder operator: price publisher + keeper for a deployment that uses the PublisherOracle.
//
//   DEPLOYMENT=../deployments/arc-testnet.json PUBLISHER_KEY=0x… KEEPER_KEY=0x… node src/main.mjs
//
// Keys: PUBLISHER_KEY and KEEPER_KEY directly, or SEED (the ops runtime's seed: role keys are
// keccak256(seed + "/publisher/0") and keccak256(seed + "/keeper/0")), or DEPLOYER_KEY alone (the seed then
// derives from it, as ops/run-testnet.mjs does). FUNDER_KEY (default: DEPLOYER_KEY) tops the two up with
// native USDC for gas when they run low.
// KEEPER_MODE=executor runs a keeper only: no publisher key, no price signing, no exchange feeds; it fills,
// liquidates, settles and sweeps against the prices already on-chain. That is how a second operator, anyone, runs
// one beside the venue's (only KEEPER_KEY, or SEED, is needed, plus gas).
// RUN_SECONDS stops it cleanly after that long (for scheduled runners); otherwise it runs until killed.
// PORT serves GET /health (JSON) for uptime checks: per-feed source ages, crossing-to-execution latency (p50/p95
// over the last hour), publishes and ticks per minute, and `slow` once that p95 passes SLOW_P95_MS.
// Prices stream from the venues' WebSockets (PRICE_STREAMS=0 polls REST only); see .env.example.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createPublicClient, createWalletClient, custom, defineChain, fallback, http, keccak256, toHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { hedgedRequest } from "./rpc.mjs";
import { BITSTAMP_WS_URL, COINBASE_WS_URL, KRAKEN_REST_URL, KRAKEN_WS_URL, makeBitstamp, makeCoinbase, makeKraken, makeMedianSource } from "./sources.mjs";
import { makeGasSponsor } from "./sponsor.mjs";
import { makeOperator } from "./operator.mjs";
import { mountSetupRelay } from "./setup-relay.mjs";

const env = process.env;
const num = (k, d) => (env[k] === undefined || env[k] === "" ? d : Number(env[k]));
const log = (scope, ...a) => console.log(`${new Date().toISOString()} [${scope}]`, ...a);
// In GitHub Actions, problems are also written as annotations (readable without the log archive).
let annotations = 0;
const annotate = (level, msg) => {
  if (!env.GITHUB_ACTIONS || annotations++ > 25) return;
  console.log(`::${level}::${String(msg).replace(/\n/g, " ").slice(0, 900)}`);
};
const fatal = (msg) => { annotate("error", msg); return new Error(msg); };
process.on("uncaughtException", (e) => { annotate("error", `keeper crashed: ${e?.stack ?? e}`); console.error(e); process.exit(1); });
process.on("unhandledRejection", (e) => { annotate("error", `keeper crashed: ${e?.stack ?? e}`); console.error(e); process.exit(1); });

function addresses() {
  const file = env.DEPLOYMENT;
  const d = file ? JSON.parse(readFileSync(file, "utf8")) : {};
  const pick = (k, e) => env[e] || d[k];
  const a = {
    engine: pick("engine", "PERP_ENGINE_ADDRESS"),
    lens: pick("lens", "ENGINE_LENS_ADDRESS"),
    vault: pick("vault", "HOUSE_VAULT_ADDRESS"),
    oracle: pick("pub", "PUBLISHER_ORACLE_ADDRESS") || d.publisherOracle,
  };
  const optional = {
    factory: env.AGENT_FACTORY_ADDRESS || d.agentFactory || null,
    usdc: env.USDC_ADDRESS || d.usdc || null,
    trailingStops: env.TRAILING_STOPS_ADDRESS || d.trailingStops || null,
    twapOrders: env.TWAP_ORDERS_ADDRESS || d.twapOrders || null,
    strategies: env.STRATEGIES_ADDRESS || d.strategies || null,
  };
  for (const [k, v] of Object.entries(a)) if (!/^0x[0-9a-fA-F]{40}$/.test(v || "")) throw fatal(`missing ${k} address (DEPLOYMENT file or env)`);
  return { ...a, ...optional, rpcUrl: env.RPC_URL || d.rpcUrl, chainId: num("CHAIN_ID", d.chainId ?? 5042002) };
}

const roleKey = (seed, role) => keccak256(toHex(`${seed}/${role}/0`));
// Same rule as ops/run-testnet.mjs: without SEED, the seed derives from the deployer key.
const seed = env.SEED || (env.DEPLOYER_KEY ? "dp-" + createHash("sha256").update(env.DEPLOYER_KEY.toLowerCase() + "/dry-powder/seed").digest("hex") : null);
function key(name, role) {
  if (env[name]) return env[name];
  if (seed) return roleKey(seed, role);
  throw fatal(`set ${name}, SEED or DEPLOYER_KEY`);
}

const a = addresses();
// Arc Testnet public RPCs (docs.arc.io), tried in order; a failing one is skipped until it recovers.
const ARC_TESTNET_RPCS = [
  "https://rpc.testnet.arc.io",
  "https://rpc.quicknode.testnet.arc.io",
  "https://rpc.drpc.testnet.arc.io",
  "https://rpc.blockdaemon.testnet.arc.io",
  "https://5042002.rpc.thirdweb.com",
];
const rpcUrls = [...new Set([
  ...(env.RPC_URLS ? env.RPC_URLS.split(/[\s,]+/).filter(Boolean) : []),
  ...(a.rpcUrl ? [a.rpcUrl] : []),
  ...(a.chainId === 5042002 ? ARC_TESTNET_RPCS : []),
])];
if (!rpcUrls.length) throw fatal("set RPC_URL or RPC_URLS");
const rpcUrl = rpcUrls[0];
const chain = defineChain({
  id: a.chainId,
  name: a.chainId === 5042002 ? "Arc Testnet" : `chain ${a.chainId}`,
  nativeCurrency: { name: "USDC", symbol: "USDC", decimals: 18 },
  rpcUrls: { default: { http: [rpcUrl] } },
  contracts: { multicall3: { address: env.MULTICALL3 || "0xcA11bde05977b3631167028862bE2a173976CA11" } },
});
// Several endpoints: reads race (src/rpc.mjs), so a slow or rate-limited endpoint costs RPC_HEDGE_MS instead of
// stalling the fast loop and with it order discovery; sends go to one endpoint at a time. Every read issued in the
// same tick is batched into one Multicall3 eth_call. One endpoint (a local chain): plain HTTP with retries.
// RPC_HEDGE_MS=0 goes back to the ordered fallback (each endpoint in turn, 15 s timeout, retries).
const hedgeMs = num("RPC_HEDGE_MS", 1_000);
const transport =
  rpcUrls.length > 1 && hedgeMs <= 0
    ? fallback(
        rpcUrls.map((u) => http(u, { retryCount: 2, retryDelay: 750, timeout: 15_000 })),
        { rank: false, retryCount: 3, retryDelay: 1_000 },
      )
    : rpcUrls.length > 1
    ? custom(
        {
          request: hedgedRequest(
            rpcUrls.map((u) => http(u, { retryCount: 0, timeout: num("RPC_TIMEOUT_MS", 10_000) })({ chain, retryCount: 0 }).request),
            { hedgeMs },
          ),
        },
        { retryCount: 1, retryDelay: 500 },
      )
    : http(rpcUrls[0], { retryCount: 2, retryDelay: 750, timeout: 15_000 });
const MC3 = chain.contracts.multicall3.address;
const probe = createPublicClient({ chain, transport });
const hasMc3 = ((await probe.getCode({ address: MC3 }).catch(() => undefined)) ?? "0x").length > 2;
// Receipt polling: every send waits for its receipt, so this bounds how many fills fit in a tick. Public RPCs
// rate-limit, so 1 s on Arc; a local chain mines instantly.
const pollingInterval = num("POLL_MS", a.chainId === 31337 ? 150 : 1_000);
const pub = createPublicClient({ chain, transport, pollingInterval, ...(hasMc3 ? { batch: { multicall: { wait: 50 } } } : {}) });
const wallet = (pk) => createWalletClient({ chain, transport, account: privateKeyToAccount(pk) });
const executorOnly = String(env.KEEPER_MODE || "").toLowerCase() === "executor";
const publisher = executorOnly ? null : wallet(key("PUBLISHER_KEY", "publisher"));
const keeper = wallet(key("KEEPER_KEY", "keeper"));
const funder = !executorOnly && (env.FUNDER_KEY || env.DEPLOYER_KEY) ? wallet(env.FUNDER_KEY || env.DEPLOYER_KEY) : null;

// "BTC-USD-TURBO=1,EUR-USD=3": per-market move thresholds in bps, by symbol.
const marketMoveBps = Object.fromEntries(
  String(env.MARKET_MOVE_BPS ?? "")
    .split(/[\s,]+/)
    .filter(Boolean)
    .map((x) => x.split(/[=:]/))
    .filter(([k, v]) => k && v !== undefined && v !== "" && Number.isFinite(Number(v)))
    .map(([k, v]) => [k, Number(v)]),
);
const opts = {
  // Reader pushes (updatePriceFeeds on its own) follow demand; fills and liquidations carry their own price. A market
  // with open interest or orders is pushed on a MOVE_BPS move (Turbo: TURBO_MOVE_BPS, any market: MARKET_MOVE_BPS)
  // or after HEARTBEAT_SECONDS; one with nothing open only every IDLE_HEARTBEAT_SECONDS. The app opens every trade
  // as a keeper order, so readers are all a push serves.
  heartbeatSeconds: num("HEARTBEAT_SECONDS", 60),
  idleHeartbeatSeconds: num("IDLE_HEARTBEAT_SECONDS", 1_800),
  moveBps: num("MOVE_BPS", 10),
  turboMoveBps: env.TURBO_MOVE_BPS ? Number(env.TURBO_MOVE_BPS) : undefined,
  marketMoveBps,
  // A reader push offers the lowest tip; the price paid never drops under MIN_PRICE_GWEI (Arc: 20).
  pushPriorityFeeGwei: num("PUSH_PRIORITY_FEE_GWEI", 0),
  runwayWarnDays: num("RUNWAY_WARN_DAYS", 2),
  // The book (positions, orders, markets) is re-read on every engine event and at least this often.
  bookRefreshMs: num("BOOK_REFRESH_MS", 5_000),
  // Settlement, add-on pokes, expiry sweeps, vault epochs and gas top-ups.
  slowTickMs: num("SLOW_TICK_MS", 3_000),
  receiptPollMs: num("RECEIPT_POLL_MS", a.chainId === 31337 ? 50 : 250),
  urgentPollMs: num("URGENT_RECEIPT_POLL_MS", a.chainId === 31337 ? 25 : 100),
  urgentConcurrency: num("URGENT_CONCURRENCY", 6),
  // Liquidations and fills are broadcast without a simulation first (URGENT_PRESIMULATE=1 restores it), at fixed
  // gas limits: a lost race then costs the gas of a revert, and the action lands a round trip sooner.
  urgentPresimulate: ["1", "true"].includes(String(env.URGENT_PRESIMULATE ?? "0")),
  urgentGasFill: num("URGENT_GAS_FILL", 2_000_000),
  urgentGasLiquidation: num("URGENT_GAS_LIQUIDATION", 500_000),
  urgentGasPerKey: num("URGENT_GAS_PER_KEY", 300_000),
  minPriceGwei: num("MIN_PRICE_GWEI", a.chainId === 5042002 ? 20 : 0),
  slowP95Ms: num("SLOW_P95_MS", 2_000),
  // Volatility guard (GUARD=1): caps new opens on the Turbo BTC and ETH markets while prices, or the keeper, are
  // too fast for the leverage they list. See guard.mjs.
  guard: {
    enabled: ["1", "true", "on"].includes(String(env.GUARD ?? "0").toLowerCase()),
    markets: String(env.GUARD_MARKETS || "BTC-USD-TURBO,ETH-USD-TURBO").split(/[\s,]+/).filter(Boolean),
    cap: num("GUARD_CAP", 1000),
    theta: num("GUARD_THETA", 2),
    jumpSigmas: num("GUARD_JUMP_SIGMAS", 6),
    halfLifeS: num("GUARD_HALF_LIFE_S", 30),
    cooldownS: num("GUARD_COOLDOWN_S", 60),
    holdS: num("GUARD_HOLD_S", 3_000),
    rearmS: num("GUARD_REARM_S", 600),
    latencyP95Ms: num("GUARD_LATENCY_P95_MS", 1_000),
    latencyMin: num("GUARD_LATENCY_MIN_SAMPLES", 3),
    latencyWindowS: num("GUARD_LATENCY_WINDOW_S", 600),
    stallMs: num("GUARD_STALL_MS", 5_000),
    etaBp: num("GUARD_NOISE_BP", 0.5),
    normalVol: { BTC: num("GUARD_NORMAL_VOL_BTC", 0.5), ETH: num("GUARD_NORMAL_VOL_ETH", 0.65) },
  },
  settleMarketDelaySeconds: num("SETTLE_MARKET_DELAY_SECONDS", 0),
  settleEpochs: !["0", "false"].includes(String(env.SETTLE_EPOCHS ?? "1")),
  settlePositionsDelaySeconds: num("SETTLE_POSITIONS_DELAY_SECONDS", 600),
  batchSize: num("BATCH_SIZE", 20),
  // Strategy pokes that place orders take about 470k gas each, so they go in smaller batches.
  strategyBatchSize: num("STRATEGY_BATCH_SIZE", 8),
  // A trailing stop moves only when its level improves by at least this many bps (one transaction per step).
  trailStepBps: num("TRAIL_STEP_BPS", 10),
  priorityFeeGwei: num("PRIORITY_FEE_GWEI", 1),
  minFeeGwei: num("MIN_FEE_GWEI", 25),
  minGas: num("MIN_GAS_USDC", 1),
  topUp: num("TOP_UP_USDC", 3),
  dryRun: env.DRY_RUN === "1" || env.DRY_RUN === "true",
};
// Prices: Kraken alone (tests, local chains) or, on Arc Testnet by default, the median of Kraken, Coinbase and
// Bitstamp with a deviation guard, so no single venue's book can move the price (PRICE_SOURCES overrides).
// Each venue streams over its public WebSocket and falls back to its REST ticker per feed. A venue given a REST
// URL of its own (a mock, a proxy) streams only from the WS URL given beside it, never from the real exchange.
const sourceNames = (env.PRICE_SOURCES || (a.chainId === 5042002 ? "kraken,coinbase,bitstamp" : "kraken")).split(",").map((x) => x.trim().toLowerCase());
const streamsOn = !["0", "false", "off"].includes(String(env.PRICE_STREAMS ?? "1").toLowerCase());
const wsUrl = (restKey, wsKey, real) => {
  if (!streamsOn) return null;
  const v = env[wsKey];
  if (v !== undefined && v !== "") return ["0", "false", "off", "none"].includes(v.toLowerCase()) ? null : v;
  return env[restKey] ? null : real;
};
const venue = (ws) => ({
  wsUrl: ws,
  // The median uses a venue's quote only while it was seen within QUOTE_MAX_AGE_MS and changed within STALE_FEED_MS.
  staleMs: num("STALE_FEED_MS", 60_000),
  maxAgeMs: num("QUOTE_MAX_AGE_MS", 5_000),
  quietMs: num("WS_QUIET_MS", 2_000),
  wsStaleMs: num("WS_STALE_MS", 10_000),
  restPollMs: num("REST_POLL_MS", ws ? 2_000 : 1_000),
  log,
});
const venues = [
  makeKraken({ restUrl: env.KRAKEN_URL || KRAKEN_REST_URL, ...venue(wsUrl("KRAKEN_URL", "KRAKEN_WS_URL", KRAKEN_WS_URL)) }),
  ...(sourceNames.includes("coinbase") ? [makeCoinbase({ restUrl: env.COINBASE_URL || undefined, ...venue(wsUrl("COINBASE_URL", "COINBASE_WS_URL", COINBASE_WS_URL)) })] : []),
  ...(sourceNames.includes("bitstamp") ? [makeBitstamp({ restUrl: env.BITSTAMP_URL || undefined, ...venue(wsUrl("BITSTAMP_URL", "BITSTAMP_WS_URL", BITSTAMP_WS_URL)) })] : []),
];
const disagreeLogged = new Map();
const loneLogged = new Map();
const kraken = makeMedianSource(venues, {
  maxDeviationBps: num("MAX_SOURCE_DEVIATION_BPS", 50),
  loneDriftBps: num("LONE_SOURCE_DRIFT_BPS", 25),
  // Two of three venues gone, or a lone venue far from the last agreed price: the feed pauses; said once a minute.
  onLone: (feed, info) => {
    const t = Date.now();
    if (t - (loneLogged.get(feed.key) ?? 0) < 60_000) return;
    loneLogged.set(feed.key, t);
    log("sources", `${feed.key}: one venue left (${info.listed} list it${info.driftBps === null ? ", no agreed price yet" : `, ${info.driftBps.toFixed(1)} bp from the last agreed price`}); not publishing`);
  },
  onDisagree: (feed, mids) => {
    // At most once a minute per feed: quotes stream in many times a second.
    const t = Date.now();
    if (t - (disagreeLogged.get(feed.key) ?? 0) < 60_000) return;
    disagreeLogged.set(feed.key, t);
    log("price", `sources disagree on ${feed.key} (${mids.map((m) => m.toPrecision(8)).join(" vs ")}): not publishing it`);
  },
});

// Gas for instant-trading session keys (Arc Testnet by default; SPONSOR_GAS=0 turns it off).
const sponsorOn = !["0", "false"].includes(String(env.SPONSOR_GAS ?? (a.chainId === 5042002 ? "1" : "0"))) && funder && a.factory && a.usdc;
const usdc18 = (x) => BigInt(Math.round(Number(x) * 1e6)) * 10n ** 12n;
const sponsor = sponsorOn
  ? makeGasSponsor({
      pub,
      funder,
      factory: a.factory,
      usdc: a.usdc,
      log,
      opts: {
        floor: usdc18(env.SPONSOR_FLOOR_USDC ?? 0.05),
        topUp: usdc18(env.SPONSOR_TOP_UP_USDC ?? 0.25),
        perKeyDaily: usdc18(env.SPONSOR_PER_KEY_DAILY_USDC ?? 1),
        globalDaily: usdc18(env.SPONSOR_DAILY_USDC ?? 25),
        minCollateral: BigInt(Math.round(Number(env.SPONSOR_MIN_COLLATERAL ?? 10) * 1e6)),
        lookbackBlocks: BigInt(env.SPONSOR_LOOKBACK_BLOCKS ?? 150_000),
        chunk: BigInt(env.SPONSOR_LOG_CHUNK ?? 2_000),
      },
    })
  : null;
// The sponsor runs inside the keeper's slow loop, after its gas top-ups: both send from the funder's key.
// The guard's calls are guardian-only: GUARDIAN_KEY, or the keeper's key when the deployment made it the guardian.
const guardian = !opts.guard.enabled
  ? null
  : env.GUARDIAN_KEY
    ? wallet(env.GUARDIAN_KEY)
    : a.guardian && keeper && a.guardian.toLowerCase() === keeper.account.address.toLowerCase()
      ? keeper
      : null;
// A guard that cannot sign would fail silently (the review's HIGH-1): say so once at start instead.
if (opts.guard.enabled && !guardian) log("guard", `GUARD=1 but no key can sign as the deployment's guardian (${a.guardian ?? "none recorded"}): set GUARDIAN_KEY; the guard will not arm`);
// Gas trouble (runway under RUNWAY_WARN_DAYS, a key that cannot pay for its next transaction): one log line and one
// annotation when it starts.
const warn = (msg) => {
  log("gas", msg);
  annotate("warning", msg);
};
const op = makeOperator({ pub, publisher, keeper, funder, guardian, chainId: a.chainId, addresses: a, kraken, opts, log, warn, background: sponsor ? [{ name: "sponsor", everyMs: 30_000, run: () => sponsor.tick() }] : [] });
const actual = await pub.getChainId().catch((e) => { throw fatal(`no RPC reachable (${rpcUrls.join(", ")}): ${e?.shortMessage ?? e?.message ?? e}`); });
if (actual !== a.chainId) throw fatal(`RPC is chain ${actual}, expected ${a.chainId}`);
annotate("notice", `keeper started (${executorOnly ? "executor only" : "publisher + keeper"}): publisher ${publisher?.account.address ?? "none"}, keeper ${keeper.account.address}`);
const streams = executorOnly ? {} : Object.fromEntries(venues.map((v) => [v.name, v.streamUrl ?? "rest only"]));
log("start", JSON.stringify({ multicall: hasMc3, sources: sourceNames, streams, gasSponsor: Boolean(sponsor), rpcUrls, chainId: a.chainId, engine: a.engine, oracle: a.oracle, mode: executorOnly ? "executor" : "full", publisher: publisher?.account.address ?? null, keeper: keeper.account.address, funder: funder?.account.address ?? null, opts }));

let last = { at: 0 };
let stopping = false;
const started = Date.now();
const runFor = num("RUN_SECONDS", 0) * 1000;
// The fast loop: chain head, engine events, a sweep of every market, heartbeats. Price moves do not wait for it.
const tickMs = Math.max(250, num("TICK_MS", 1000));

// Set-up relay on PORT (POST /setup, GET /setup/health; setup-relay.mjs): SETUP_RELAY=1, default on for practice.
const setupRelay = await mountSetupRelay({ env, pub, chain, transport, addresses: a, key, funder, log, executorOnly });
const healthBody = () => ({ ok: Date.now() - last.at < 60_000, last, stats: op.stats, kraken: op.krakenOk(), sources: sourceNames, ...op.health(), sponsor: sponsor?.stats ?? null, relayUrl: setupRelay?.publicUrl() ?? null, uptimeS: Math.round((Date.now() - started) / 1000) });
if (env.PORT) {
  createServer((req, res) => {
    if (setupRelay?.serve(req, res)) return;
    res.writeHead(req.url === "/health" ? 200 : 404, { "content-type": "application/json" }).end(JSON.stringify(healthBody()));
  }).listen(Number(env.PORT));
}
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => (stopping = true));

// A compact speed summary for the status line (the full picture is /health): [p50, p95, n] per kind.
const speed = (h = op.health()) => {
  const l = h.latency;
  return {
    latencyMs: { liquidation: [l.liquidation.p50Ms, l.liquidation.p95Ms, l.liquidation.n], fill: [l.fill.p50Ms, l.fill.p95Ms, l.fill.n] },
    perMin: h.rates,
    slow: h.slow,
    via: Object.fromEntries(Object.entries(h.streams ?? {}).map(([k, v]) => [k, v?.via ?? null])),
    gas: h.gas?.total ?? null,
  };
};

await op.start();
let lastReport = 0;
let failures = 0;
let slowSince = 0;
let slowNoted = 0;
while (!stopping && (!runFor || Date.now() - started < runFor)) {
  const t0 = Date.now();
  try {
    last = { at: Date.now(), ...(await op.tick()) };
    failures = 0;
  } catch (e) {
    failures++;
    log("tick", "failed:", String(e?.shortMessage ?? e?.message ?? e).split("\n")[0]);
    if (failures <= 3 || failures % 20 === 0) annotate("warning", `tick failed (${failures}): ${String(e?.shortMessage ?? e?.message ?? e).split("\n").slice(0, 3).join(" ")}`);
    if (failures > 50) throw e;
  }
  // `slow`: the crossing-to-execution p95 over the last hour is above SLOW_P95_MS. Annotated when it starts (then at
  // most every 30 minutes while it lasts) and when it ends, so the run's summary shows when the keeper slowed.
  const h = op.health();
  if (h.slow) {
    if (!slowSince) slowSince = Date.now();
    if (Date.now() - slowNoted > 30 * 60_000) {
      slowNoted = Date.now();
      const l = h.latency;
      annotate("warning", `keeper slow: crossing-to-execution p95 ${l.all.p95Ms} ms over the last hour, over ${h.slowThresholdMs} ms (liquidations p95 ${l.liquidation.p95Ms ?? "-"} ms of ${l.liquidation.n}, fills p95 ${l.fill.p95Ms ?? "-"} ms of ${l.fill.n})`);
      log("slow", JSON.stringify(l));
    }
  } else if (slowSince) {
    annotate("notice", `keeper back under ${h.slowThresholdMs} ms p95 after ${Math.round((Date.now() - slowSince) / 60_000)} min`);
    slowSince = 0;
    slowNoted = 0;
  }
  if (Date.now() - lastReport > 60_000) {
    lastReport = Date.now();
    log("status", JSON.stringify({ ...last, ...op.stats, ...speed(h), ...(sponsor ? { sponsor: sponsor.stats } : {}) }));
  }
  await new Promise((r) => setTimeout(r, Math.max(50, tickMs - (Date.now() - t0)) * (failures ? Math.min(8, failures) : 1)));
}
const final = { ...speed(), gasUsed: op.health().gasUsed };
await op.stop();
log("stop", JSON.stringify({ ...op.stats, ...final }));
process.exit(0);
