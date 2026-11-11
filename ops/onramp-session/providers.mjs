// The calls to the payment providers: each creates a single-use payment window for one purchase and returns its URL.
//
// ┌──────────────────────────────────────────────────────────────────────────────────────────────────────────────┐
// │ PARTLY CONFIRMED. Everything provider-specific is in this file; each assumption that could not be checked    │
// │ against the provider's public docs is marked CHECK (README.md, "Before going live"). The Arc Onramp Kit call │
// │ is a stub that refuses until it is filled in from Circle's docs, which could not be read.                    │
// └──────────────────────────────────────────────────────────────────────────────────────────────────────────────┘

export class ProviderError extends Error {
  /** @param {"not-configured" | "not-implemented" | "upstream"} code */
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/** Which provider this server is set up for, and whether its secrets are present. */
export function providerStatus(env) {
  const provider = env.ONRAMP_PROVIDER;
  if (provider === "transak") {
    const missing = ["TRANSAK_API_KEY", "TRANSAK_API_SECRET"].filter((k) => !env[k]);
    return { provider, ready: missing.length === 0, missing, implemented: true };
  }
  if (provider === "arc-onramp-kit") {
    const missing = ["CIRCLE_API_KEY"].filter((k) => !env[k]);
    return { provider, ready: false, missing, implemented: false };
  }
  return { provider: null, ready: false, missing: ["ONRAMP_PROVIDER"], implemented: false };
}

/**
 * A payment window for `purchase` ({ address, amount: "250.00", currency, referrerDomain, userIp }).
 * Returns { widgetUrl, expiresAt? } (expiresAt: unix seconds).
 */
export async function createWidgetUrl(env, purchase, { fetch: fetchImpl = fetch, now = Date.now } = {}) {
  const status = providerStatus(env);
  if (status.provider === "transak") {
    if (!status.ready) throw new ProviderError("not-configured", `Missing ${status.missing.join(", ")}`);
    return transakWidgetUrl(env, purchase, fetchImpl, now);
  }
  if (status.provider === "arc-onramp-kit") return arcOnrampKitWidgetUrl(env, purchase, fetchImpl);
  throw new ProviderError("not-configured", "ONRAMP_PROVIDER must be transak or arc-onramp-kit");
}

// ─────────────────────────────── Transak ───────────────────────────────
//
// Confirmed on docs.transak.com (2026-11-11): "Create Widget URL" is POST {gateway}/api/v2/auth/session on
// api-gateway.transak.com (staging: api-gateway-stg.transak.com), headers access-token (the Partner Access Token),
// x-api-key (the partner API key) and x-user-ip (the buyer's IP), body { widgetParams: { apiKey, referrerDomain,
// cryptoCurrencyCode, fiatCurrency, fiatAmount, … } }, reply { data: { widgetUrl } }; the URL is single-use and
// expires after 5 minutes; backend only, from IPs Transak has whitelisted. Refreshing the access token invalidates
// the previous one.

const TRANSAK = {
  production: { api: "https://api.transak.com", gateway: "https://api-gateway.transak.com" },
  staging: { api: "https://api-stg.transak.com", gateway: "https://api-gateway-stg.transak.com" },
};

/**
 * The partner access token, kept until a minute before it expires. Each process (each isolate on Workers) keeps its
 * own, and fetching a new one invalidates the last, so a server with many instances should share one (README.md).
 */
let cachedToken = null;

/** For tests: forget the cached token. */
export function resetProviderCache() {
  cachedToken = null;
}

const transakHosts = (env) => TRANSAK[env.TRANSAK_ENV === "staging" ? "staging" : "production"];

async function upstreamJson(res, what) {
  let body = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  if (!res.ok) throw new ProviderError("upstream", `${what} answered HTTP ${res.status}`);
  return body;
}

/**
 * CHECK: the "Refresh Access Token" call itself (its page could not be read): assumed POST
 * {api}/partners/api/v2/refresh-token with the header `api-secret: <API secret>` and the body { apiKey }, reply
 * { data: { accessToken, expiresAt } } with expiresAt in unix seconds.
 */
async function transakAccessToken(env, fetchImpl, now, fresh = false) {
  if (!fresh && cachedToken && cachedToken.apiKey === env.TRANSAK_API_KEY && cachedToken.expiresAt * 1000 - 60_000 > now()) return cachedToken.token;
  const res = await fetchImpl(`${transakHosts(env).api}/partners/api/v2/refresh-token`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json", "api-secret": env.TRANSAK_API_SECRET },
    body: JSON.stringify({ apiKey: env.TRANSAK_API_KEY }),
  });
  const body = await upstreamJson(res, "Transak's token endpoint");
  const token = body?.data?.accessToken;
  if (typeof token !== "string" || token === "") throw new ProviderError("upstream", "Transak sent no access token");
  const expiresAt = Number(body?.data?.expiresAt);
  cachedToken = { apiKey: env.TRANSAK_API_KEY, token, expiresAt: Number.isFinite(expiresAt) ? expiresAt : Math.floor(now() / 1000) + 3_600 };
  return token;
}

async function transakWidgetUrl(env, purchase, fetchImpl, now) {
  const widgetParams = {
    apiKey: env.TRANSAK_API_KEY,
    referrerDomain: purchase.referrerDomain,
    cryptoCurrencyCode: "USDC",
    fiatAmount: Number(purchase.amount),
    fiatCurrency: purchase.currency,
    // CHECK: these four are Transak's widget query parameters, which now go inside widgetParams; the page that
    // lists them could not be read. walletAddress locks delivery to the trader's address; "arc" as Arc's network
    // code is a guess (TRANSAK_NETWORK overrides it). Verify all four in staging before going live.
    network: env.TRANSAK_NETWORK || "arc",
    walletAddress: purchase.address,
    disableWalletAddressForm: true,
    productsAvailed: "BUY",
  };
  const send = async (token) =>
    fetchImpl(`${transakHosts(env).gateway}/api/v2/auth/session`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        "access-token": token,
        "x-api-key": env.TRANSAK_API_KEY,
        ...(purchase.userIp ? { "x-user-ip": purchase.userIp } : {}),
      },
      body: JSON.stringify({ widgetParams }),
    });
  let res = await send(await transakAccessToken(env, fetchImpl, now));
  // Another instance may have refreshed the token (which invalidates ours): refresh once and retry.
  if (res.status === 401) res = await send(await transakAccessToken(env, fetchImpl, now, true));
  const body = await upstreamJson(res, "Transak's session endpoint");
  const widgetUrl = body?.data?.widgetUrl;
  if (typeof widgetUrl !== "string" || !/^https:\/\/[^/]*\.transak\.com\//.test(widgetUrl)) throw new ProviderError("upstream", "Transak sent no usable widget URL");
  return { widgetUrl, expiresAt: Math.floor(now() / 1000) + 5 * 60 };
}

// ─────────────────────────────── Circle's Arc Onramp Kit ───────────────────────────────

/**
 * TO FILL IN from Circle's Arc Onramp Kit docs (docs.arc.io/app-kit/onramp; Circle's sample fetches a session from
 * the integrator's own server: "requires session route on server"). Those pages could not be read when this was
 * written, so nothing here guesses the request. It needs: a session for { address, amount, currency } created with
 * CIRCLE_API_KEY (and whatever else the Kit asks for), returned as { widgetUrl } for the payment window it opens.
 * If the Kit returns a token for its own browser SDK instead of a URL, the app's session provider needs the matching
 * change (frontend/src/lib/onramp.ts, startSession). Until then this server refuses Kit sessions, and the app shows
 * the card option as unavailable rather than half working.
 */
async function arcOnrampKitWidgetUrl(_env, _purchase, _fetchImpl) {
  throw new ProviderError("not-implemented", "The Arc Onramp Kit call is not filled in yet (ops/onramp-session/providers.mjs).");
}
