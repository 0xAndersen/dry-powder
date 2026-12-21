import { isAddress, getAddress, type Address } from "viem";

export type OracleMode = "publisher" | "pyth";

/**
 * The two deployments one app can hold. Practice: Arc Testnet with test collateral, the default and the only one
 * a plain (flat) config describes. Live: Arc mainnet with real USDC, offered once a config names it.
 */
export type NetworkMode = "practice" | "live";

/** Deployment-specific settings. Standalone builds read them from the container environment on every
 *  request; static builds read `config.json` at runtime, with URL query overrides. */
export type RuntimeConfig = {
  /** Which of the app's deployments this is. */
  network: NetworkMode;
  chainId: number;
  rpcUrl: string;
  explorerUrl: string;
  perpEngine: Address;
  engineLens: Address;
  houseVault: Address;
  rewardToken: Address;
  /** AgentAccountFactory; null when this deployment has none (the Agents page then explains). */
  agentFactory: Address | null;
  /** TrailingStops add-on (v3.1); null when this deployment has none (no trailing stops offered). */
  trailingStops: Address | null;
  /** TwapOrders add-on (v3.1); null when this deployment has none (no TWAP orders offered). */
  twapOrders: Address | null;
  /** Strategies add-on (v3.2): on-chain trend, mean-reversion and copy agents; null when absent. */
  strategies: Address | null;
  /** AgentRegistry (v3.2): accounts listed as agents; null when absent. */
  agentRegistry: Address | null;
  /** PrizeDistributor (v3.2): season prizes; null when absent. */
  prizeDistributor: Address | null;
  usdc: Address;
  oracleMode: OracleMode;
  collateralSymbol: string;
  collateralIsTest: boolean;
  krakenUrl: string;
  hermesUrl: string;
  pythApiKey: string;
  /**
   * Where the indexer's stats.json is published (absolute, or relative to the app). Null: the app's default for the
   * chain, if any (see lib/stats-file.ts). Never taken from the page address.
   */
  statsUrl: string | null;
  /** Unix seconds the engine was deployed (from the deployment file), or null: bounds how far back history reads. */
  deployedAt: number | null;
  /** Card payments (lib/onramp.ts): the deployment's session server (ops/onramp-session); null hides that provider. */
  onrampSessionUrl: string | null;
  /** Card payments through Ramp Network (USDC on Base, then CCTP to Arc): its publishable host key; null hides it. */
  rampHostApiKey: string | null;
  /** The one-signature set-up relay (ops/setup-relay, docs/sign-to-trade.md); null: the hosted keeper's, if any. */
  setupRelayUrl: string | null;
  /** Query parameters that replaced a configured value. Shown in the UI so a crafted link is visible. */
  overrides: string[];
};

export type RuntimeConfigResult = { ok: true; config: RuntimeConfig } | { ok: false; problems: string[] };

/**
 * One row per setting: environment name, `config.json` key, URL query parameter.
 *
 * Only contract addresses have a query parameter, and only review builds read them (urlOverridesEnabled). A link can
 * never change the chain, the RPC, the collateral or the price sources: on a review build it can only point the app
 * at other contracts on the configured chain.
 */
export const CONFIG_KEYS = [
  { env: "PERP_ENGINE_ADDRESS", json: "perpEngineAddress", query: "engine" },
  { env: "ENGINE_LENS_ADDRESS", json: "engineLensAddress", query: "lens" },
  { env: "HOUSE_VAULT_ADDRESS", json: "houseVaultAddress", query: "vault" },
  { env: "REWARD_TOKEN_ADDRESS", json: "rewardTokenAddress", query: "token" },
  { env: "USDC_ADDRESS", json: "usdcAddress", query: null },
  { env: "AGENT_FACTORY_ADDRESS", json: "agentFactoryAddress", query: "agents" },
  { env: "TRAILING_STOPS_ADDRESS", json: "trailingStopsAddress", query: "trails" },
  { env: "TWAP_ORDERS_ADDRESS", json: "twapOrdersAddress", query: "twaps" },
  { env: "STRATEGIES_ADDRESS", json: "strategiesAddress", query: "strategies" },
  { env: "AGENT_REGISTRY_ADDRESS", json: "agentRegistryAddress", query: "registry" },
  { env: "PRIZE_DISTRIBUTOR_ADDRESS", json: "prizeDistributorAddress", query: "prizes" },
  { env: "RPC_URL", json: "rpcUrl", query: null },
  { env: "CHAIN_ID", json: "chainId", query: null },
  { env: "ORACLE_MODE", json: "oracleMode", query: null },
  { env: "COLLATERAL_SYMBOL", json: "collateralSymbol", query: null },
  { env: "COLLATERAL_IS_TEST", json: "collateralIsTest", query: null },
  { env: "KRAKEN_URL", json: "krakenUrl", query: null },
  { env: "HERMES_URL", json: "hermesUrl", query: null },
  { env: "PYTH_API_KEY", json: "pythApiKey", query: null },
  { env: "EXPLORER_URL", json: "explorerUrl", query: null },
  { env: "STATS_URL", json: "statsUrl", query: null },
  { env: "DEPLOYED_AT", json: "deployedAt", query: null },
  // Card payments: never from the URL, so a crafted link cannot send a trader to another payment server.
  { env: "ONRAMP_SESSION_URL", json: "onrampSessionUrl", query: null },
  { env: "RAMP_HOST_API_KEY", json: "rampHostApiKey", query: null },
  // The set-up relay: never from the URL either, so a crafted link cannot route a trader's signature elsewhere.
  { env: "SETUP_RELAY_URL", json: "setupRelayUrl", query: null },
] as const;

export type ConfigEnvName = (typeof CONFIG_KEYS)[number]["env"];
export type RawConfig = Partial<Record<ConfigEnvName, string>>;

/**
 * True only in a review build, where NEXT_PUBLIC_URL_OVERRIDES was "1" at build time. next.config.ts sets it to a
 * literal "0" or "1", so a normal build compiles this to `false` and the query is never read.
 */
export function urlOverridesEnabled(): boolean {
  try {
    return process.env.NEXT_PUBLIC_URL_OVERRIDES === "1";
  } catch {
    return false;
  }
}

/** Query parameters that must survive navigation between pages of a static deployment. */
export const STICKY_QUERY_KEYS: readonly string[] = urlOverridesEnabled()
  ? [...CONFIG_KEYS.flatMap((k) => (k.query ? [k.query] : [])), "account"]
  : ["account"];

type Defaults = {
  USDC_ADDRESS: string;
  RPC_URL: string;
  HERMES_URL: string;
  KRAKEN_URL: string;
  CHAIN_ID: string;
  EXPLORER_URL: string;
  ORACLE_MODE: string;
  COLLATERAL_SYMBOL: string;
};

/** Arc Testnet for Practice, Arc mainnet for Live (docs.arc.io: chain ids, public RPCs, explorers). */
const DEFAULTS_BY_NETWORK: Record<NetworkMode, Defaults> = {
  practice: {
    USDC_ADDRESS: "0x3600000000000000000000000000000000000000",
    RPC_URL: "https://rpc.testnet.arc.io",
    HERMES_URL: "https://hermes.pyth.network",
    KRAKEN_URL: "https://api.kraken.com",
    CHAIN_ID: "5042002",
    EXPLORER_URL: "https://explorer.testnet.arc.io",
    ORACLE_MODE: "publisher",
    COLLATERAL_SYMBOL: "USDC",
  },
  live: {
    USDC_ADDRESS: "0x3600000000000000000000000000000000000000",
    RPC_URL: "https://rpc.mainnet.arc.io",
    HERMES_URL: "https://hermes.pyth.network",
    KRAKEN_URL: "https://api.kraken.com",
    CHAIN_ID: "5042",
    EXPLORER_URL: "https://explorer.arc.io",
    ORACLE_MODE: "publisher",
    COLLATERAL_SYMBOL: "USDC",
  },
};

function trimSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

/** Picks the known settings out of `process.env`. `prefix` reads another deployment's set (`LIVE_PERP_ENGINE_ADDRESS`, …). */
export function rawFromEnv(env: Record<string, string | undefined>, prefix = ""): RawConfig {
  const out: RawConfig = {};
  for (const key of CONFIG_KEYS) {
    const value = env[`${prefix}${key.env}`];
    if (typeof value === "string" && value.trim() !== "") out[key.env] = value.trim();
  }
  return out;
}

/** Reads a parsed `config.json`. Accepts the camelCase keys and, for convenience, the env names. */
export function rawFromJson(json: unknown): RawConfig {
  const out: RawConfig = {};
  if (!json || typeof json !== "object") return out;
  const record = json as Record<string, unknown>;
  for (const key of CONFIG_KEYS) {
    const value = record[key.json] ?? record[key.env];
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      const text = String(value).trim();
      if (text !== "") out[key.env] = text;
    }
  }
  return out;
}

/** Reads overrides from a URL query string. Returns the settings and the parameter names that were used. */
export function rawFromQuery(params: URLSearchParams, enabled: boolean = urlOverridesEnabled()): { raw: RawConfig; used: string[] } {
  const raw: RawConfig = {};
  const used: string[] = [];
  if (!enabled) return { raw, used };
  for (const key of CONFIG_KEYS) {
    if (!key.query) continue;
    const value = params.get(key.query);
    if (value !== null && value.trim() !== "") {
      raw[key.env] = value.trim();
      used.push(key.query);
    }
  }
  return { raw, used };
}

/** Validates settings. Never throws: problems are reported so the UI can explain them. */
export function readRuntimeConfig(raw: RawConfig, overrides: string[] = [], network: NetworkMode = "practice"): RuntimeConfigResult {
  const problems: string[] = [];
  const DEFAULTS = DEFAULTS_BY_NETWORK[network];
  const value = (name: ConfigEnvName): string => (raw[name] ?? "").trim();

  const address = (name: ConfigEnvName, fallback?: string): Address => {
    const text = value(name) || fallback || "";
    if (!text) {
      problems.push(`${name} is not set`);
      return "0x0000000000000000000000000000000000000000";
    }
    if (!isAddress(text, { strict: false })) {
      problems.push(`${name} is not a valid address (got "${text}")`);
      return "0x0000000000000000000000000000000000000000";
    }
    return getAddress(text);
  };

  const url = (name: "RPC_URL" | "HERMES_URL" | "KRAKEN_URL" | "EXPLORER_URL"): string => {
    const text = value(name) || DEFAULTS[name];
    try {
      const parsed = new URL(text);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("protocol");
    } catch {
      problems.push(`${name} is not a valid http(s) URL (got "${text}")`);
    }
    return trimSlash(text);
  };

  const perpEngine = address("PERP_ENGINE_ADDRESS");
  const engineLens = address("ENGINE_LENS_ADDRESS");
  const houseVault = address("HOUSE_VAULT_ADDRESS");
  const rewardToken = address("REWARD_TOKEN_ADDRESS");
  const agentFactory = value("AGENT_FACTORY_ADDRESS") ? address("AGENT_FACTORY_ADDRESS") : null;
  const trailingStops = value("TRAILING_STOPS_ADDRESS") ? address("TRAILING_STOPS_ADDRESS") : null;
  const twapOrders = value("TWAP_ORDERS_ADDRESS") ? address("TWAP_ORDERS_ADDRESS") : null;
  const strategies = value("STRATEGIES_ADDRESS") ? address("STRATEGIES_ADDRESS") : null;
  const agentRegistry = value("AGENT_REGISTRY_ADDRESS") ? address("AGENT_REGISTRY_ADDRESS") : null;
  const prizeDistributor = value("PRIZE_DISTRIBUTOR_ADDRESS") ? address("PRIZE_DISTRIBUTOR_ADDRESS") : null;
  const usdc = address("USDC_ADDRESS", DEFAULTS.USDC_ADDRESS);
  const rpcUrl = url("RPC_URL");
  const hermesUrl = url("HERMES_URL");
  const krakenUrl = url("KRAKEN_URL");
  const explorerUrl = url("EXPLORER_URL");

  const rawChainId = value("CHAIN_ID") || DEFAULTS.CHAIN_ID;
  const chainId = Number(rawChainId);
  if (!Number.isSafeInteger(chainId) || chainId <= 0) {
    problems.push(`CHAIN_ID is not a positive integer (got "${rawChainId}")`);
  }

  const rawMode = (value("ORACLE_MODE") || DEFAULTS.ORACLE_MODE).toLowerCase();
  if (rawMode !== "publisher" && rawMode !== "pyth") {
    problems.push(`ORACLE_MODE must be "publisher" or "pyth" (got "${rawMode}")`);
  }

  const collateralSymbol = (value("COLLATERAL_SYMBOL") || DEFAULTS.COLLATERAL_SYMBOL).slice(0, 12);
  const collateralIsTest = /^(1|true|yes|on)$/i.test(value("COLLATERAL_IS_TEST"));

  // Absolute http(s), or a path relative to the app (a static host serving stats.json next to it).
  const rawStats = value("STATS_URL");
  let statsUrl: string | null = null;
  if (rawStats) {
    if (/^https?:\/\//i.test(rawStats) || /^(\.{1,2}\/|\/)[^\s]*$/.test(rawStats)) statsUrl = rawStats;
    else problems.push(`STATS_URL must be an http(s) URL or a relative path (got "${rawStats}")`);
  }

  // ISO time or unix seconds; anything else is ignored (it only bounds history reads).
  const rawDeployed = value("DEPLOYED_AT");
  let deployedAt: number | null = null;
  if (rawDeployed) {
    const n = /^\d+$/.test(rawDeployed) ? Number(rawDeployed) : Math.floor(Date.parse(rawDeployed) / 1000);
    if (Number.isFinite(n) && n > 1_500_000_000) deployedAt = n;
  }

  // Card payments (docs/card-payments.md): optional; a session server must be https (http only on this machine).
  const rawSession = value("ONRAMP_SESSION_URL");
  let onrampSessionUrl: string | null = null;
  if (rawSession) {
    let secure = false;
    try {
      secure = new URL(rawSession).protocol === "https:" || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(rawSession);
    } catch {
      secure = false;
    }
    if (secure) onrampSessionUrl = rawSession;
    else problems.push(`ONRAMP_SESSION_URL must be an https URL (got "${rawSession}")`);
  }
  // The set-up relay (docs/sign-to-trade.md): optional; https, or http on this machine.
  const rawRelay = value("SETUP_RELAY_URL").replace(/\/+$/, "");
  let setupRelayUrl: string | null = null;
  if (rawRelay) {
    if (/^https:\/\/[^\s?#]+$/i.test(rawRelay) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/[^\s?#]*)?$/i.test(rawRelay)) setupRelayUrl = rawRelay;
    else problems.push(`SETUP_RELAY_URL must be an https URL (got "${rawRelay}")`);
  }
  const rawRamp = value("RAMP_HOST_API_KEY");
  if (rawRamp && !/^[\w.-]{8,200}$/.test(rawRamp)) problems.push("RAMP_HOST_API_KEY does not look like a Ramp host API key");

  if (problems.length > 0) return { ok: false, problems };
  return {
    ok: true,
    config: {
      network,
      chainId,
      rpcUrl,
      explorerUrl,
      perpEngine,
      engineLens,
      houseVault,
      rewardToken,
      agentFactory,
      trailingStops,
      twapOrders,
      strategies,
      agentRegistry,
      prizeDistributor,
      usdc,
      oracleMode: rawMode as OracleMode,
      collateralSymbol,
      collateralIsTest,
      krakenUrl,
      hermesUrl,
      pythApiKey: value("PYTH_API_KEY"),
      statsUrl,
      deployedAt,
      onrampSessionUrl,
      rampHostApiKey: rawRamp || null,
      setupRelayUrl,
      overrides,
    },
  };
}

// ─────────────────────────────── Practice and Live ───────────────────────────────

/** Both deployments, validated. */
export type NetworkSet = {
  practice: RuntimeConfig;
  /** Null: no live deployment is configured, so Live is shown locked. */
  live: RuntimeConfig | null;
  /** Why a live deployment that was named could not be used (Live stays locked; Practice works as usual). */
  liveProblems: string[];
};

export type NetworkSetResult = { ok: true; networks: NetworkSet } | { ok: false; problems: string[] };

/** The raw settings of each deployment, before validation. */
export type RawNetworks = { practice: RawConfig; live: RawConfig | null; problems: string[] };

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/**
 * Reads a parsed `config.json` in either shape:
 *
 *   { "networks": { "practice": { …settings… }, "live": { …settings… } }, "pushRelayUrl": "…" }
 *   { …settings… }                       (today's flat file: the practice deployment only)
 *
 * Each network holds the same keys a flat file does (`perpEngineAddress`, `rpcUrl`, `chainId`, …). Keys outside
 * `networks` (the push relay, the prizes location) belong to the app, not to a deployment, and are read elsewhere.
 */
export function rawNetworksFromJson(json: unknown): RawNetworks {
  if (!isRecord(json) || !("networks" in json)) return { practice: rawFromJson(json), live: null, problems: [] };
  const networks = json.networks;
  if (!isRecord(networks)) return { practice: {}, live: null, problems: ['"networks" must be an object with "practice" and, optionally, "live"'] };
  const problems: string[] = [];
  if (!isRecord(networks.practice)) problems.push('"networks.practice" is missing: Practice is the deployment every visitor starts on');
  const unknown = Object.keys(networks).filter((k) => k !== "practice" && k !== "live");
  if (unknown.length > 0) problems.push(`"networks" has unknown entries (${unknown.join(", ")}): use "practice" and "live"`);
  const live = networks.live;
  return {
    practice: rawFromJson(networks.practice),
    live: live === undefined || live === null ? null : rawFromJson(live),
    problems,
  };
}

/** Server builds: today's variables are Practice; the same names with a `LIVE_` prefix, when any is set, are Live. */
export function rawNetworksFromEnv(env: Record<string, string | undefined>): RawNetworks {
  const live = rawFromEnv(env, "LIVE_");
  return { practice: rawFromEnv(env), live: Object.keys(live).length > 0 ? live : null, problems: [] };
}

/**
 * Validates both deployments. URL query overrides exist only in review builds, carry contract addresses only, and apply
 * to Practice only: a crafted link can never change the chain, the RPC or the price sources, and never touches Live. A live deployment that does not check out leaves
 * Live locked with its problems listed; only a broken Practice stops the app.
 */
export function readNetworks(raw: RawNetworks, query: { raw: RawConfig; used: string[] } = { raw: {}, used: [] }): NetworkSetResult {
  const practice = readRuntimeConfig({ ...raw.practice, ...query.raw }, query.used, "practice");
  if (!practice.ok || raw.problems.length > 0) {
    return { ok: false, problems: [...raw.problems, ...(practice.ok ? [] : practice.problems.map((p) => (raw.live ? `practice: ${p}` : p)))] };
  }
  if (!raw.live) return { ok: true, networks: { practice: practice.config, live: null, liveProblems: [] } };
  const live = readRuntimeConfig(raw.live, [], "live");
  const liveProblems = live.ok ? [] : live.problems.map((p) => `live: ${p}`);
  if (live.ok) {
    if (live.config.chainId === practice.config.chainId) liveProblems.push(`live: CHAIN_ID ${live.config.chainId} is the practice chain; Live needs its own chain`);
    if (live.config.collateralIsTest) liveProblems.push("live: COLLATERAL_IS_TEST is set; Live trades real USDC only");
  }
  return {
    ok: true,
    // Live has no one-signature set-up relay for now (docs/sign-to-trade.md: practice only): one named for it is ignored.
    networks: { practice: practice.config, live: live.ok && liveProblems.length === 0 ? { ...live.config, setupRelayUrl: null } : null, liveProblems },
  };
}

/** True in the bundle produced by `npm run build:static`. */
export const IS_STATIC_BUILD = process.env.NEXT_PUBLIC_BUILD_TARGET === "static";
