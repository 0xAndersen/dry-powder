// The session server behind the app's card payments ("session" provider, frontend/src/lib/onramp.ts). It holds the
// provider's secret key, which must never reach a browser, and creates one single-use payment window per purchase.
//
//   GET     <any path>  { provider, minAmount, maxAmount, currencies }: which service, its limits (the app's check)
//   POST    <any path>  { address, amount, currency } -> { widgetUrl, provider, expiresAt }
//   OPTIONS <any path>  CORS preflight
//   GET     /health     { ok, provider, ready } for monitoring, from anywhere
//
// Browsers may call it only from ALLOWED_ORIGINS; sessions are rate-limited per client IP. Nothing is stored and no
// address or amount is logged: they go to the provider and nowhere else. Web-standard Request/Response only, so the
// same code runs as a Cloudflare Worker (worker.mjs) and under plain Node (server.mjs).
import { ProviderError, createWidgetUrl, providerStatus } from "./providers.mjs";

const MAX_BODY_BYTES = 2_048;

const numberOr = (raw, fallback) => {
  const n = Number(raw);
  return raw !== undefined && raw !== "" && Number.isFinite(n) && n > 0 ? n : fallback;
};

export function readSettings(env) {
  return {
    origins: new Set(
      String(env.ALLOWED_ORIGINS ?? "")
        .split(",")
        .map((o) => o.trim().replace(/\/+$/, ""))
        .filter(Boolean),
    ),
    minAmount: numberOr(env.MIN_AMOUNT_USD, 10),
    maxAmount: numberOr(env.MAX_AMOUNT_USD, 5_000),
    currencies: String(env.FIAT_CURRENCIES || "USD")
      .split(",")
      .map((c) => c.trim().toUpperCase())
      .filter((c) => /^[A-Z]{3}$/.test(c)),
    limit: numberOr(env.RATE_LIMIT, 10),
    windowMs: numberOr(env.RATE_LIMIT_WINDOW_SECONDS, 600) * 1_000,
  };
}

/** A fixed-window counter per key, in memory (per process; per isolate on Workers, where a binding is better). */
export function memoryLimiter(limit, windowMs, now = Date.now) {
  const hits = new Map();
  return {
    async take(key) {
      const t = now();
      if (hits.size > 10_000) for (const [k, v] of hits) if (v.resetAt <= t) hits.delete(k);
      const entry = hits.get(key);
      if (!entry || entry.resetAt <= t) {
        hits.set(key, { count: 1, resetAt: t + windowMs });
        return { ok: true, retryAfter: 0 };
      }
      entry.count += 1;
      return entry.count <= limit ? { ok: true, retryAfter: 0 } : { ok: false, retryAfter: Math.ceil((entry.resetAt - t) / 1_000) };
    },
  };
}

function json(status, body, headers = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers } });
}

/** "250", "99.5", 250.5 -> "250.50"; null when it is not a dollar amount with at most cents. */
export function dollars(raw) {
  const text = typeof raw === "number" && Number.isFinite(raw) ? raw.toFixed(2) : typeof raw === "string" ? raw.trim() : "";
  if (!/^\d{1,9}(\.\d{1,2})?$/.test(text)) return null;
  return Number(text).toFixed(2);
}

/**
 * `env`: the settings (see README.md). `deps`: { fetch, now, limiter, log } for tests and the Worker's rate-limit
 * binding. Returns `handle(request, { clientIp })`.
 */
export function createHandler(env, deps = {}) {
  const settings = readSettings(env);
  const limiter = deps.limiter ?? memoryLimiter(settings.limit, settings.windowMs, deps.now);
  const log = deps.log ?? ((...args) => console.error("[onramp-session]", ...args));

  return async function handle(request, { clientIp = "" } = {}) {
    const url = new URL(request.url);
    const status = providerStatus(env);
    if (request.method === "GET" && url.pathname.replace(/\/+$/, "").endsWith("/health")) {
      return json(200, { ok: true, provider: status.provider, ready: status.ready });
    }

    // Only the app's own pages may use the provider's key from a browser. (CORS is not authentication: the rate
    // limit is what bounds everyone else.)
    const origin = request.headers.get("origin") ?? "";
    if (!settings.origins.has(origin)) return json(403, { error: "This origin may not create payment sessions." });
    const cors = {
      "access-control-allow-origin": origin,
      "access-control-allow-methods": "GET, POST, OPTIONS",
      "access-control-allow-headers": "content-type, accept",
      "access-control-max-age": "600",
      vary: "origin",
    };
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });

    if (!status.implemented && status.provider) return json(501, { error: "Card payments are not set up on this server yet." }, cors);
    if (!status.ready) {
      log(`not configured: missing ${status.missing.join(", ")}`);
      return json(503, { error: "Card payments are not set up on this server yet." }, cors);
    }
    if (request.method === "GET") {
      return json(200, { provider: status.provider, minAmount: settings.minAmount, maxAmount: settings.maxAmount, currencies: settings.currencies }, cors);
    }
    if (request.method !== "POST") return json(405, { error: "Use GET or POST." }, { ...cors, allow: "GET, POST, OPTIONS" });

    if (!/^application\/json\b/i.test(request.headers.get("content-type") ?? "")) return json(415, { error: "Send JSON." }, cors);
    const text = await request.text();
    if (new TextEncoder().encode(text).length > MAX_BODY_BYTES) return json(413, { error: "The request is too large." }, cors);
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      return json(400, { error: "The request is not valid JSON." }, cors);
    }
    const address = typeof body?.address === "string" ? body.address.trim() : "";
    if (!/^0x[0-9a-fA-F]{40}$/.test(address)) return json(400, { error: "Address is not valid." }, cors);
    const amount = dollars(body?.amount);
    if (amount === null) return json(400, { error: "Amount must be a dollar amount, such as 250.00." }, cors);
    if (Number(amount) < settings.minAmount || Number(amount) > settings.maxAmount) {
      return json(400, { error: `Amount must be between $${settings.minAmount.toFixed(2)} and $${settings.maxAmount.toFixed(2)}.` }, cors);
    }
    const currency = typeof body?.currency === "string" ? body.currency.trim().toUpperCase() : "USD";
    if (!settings.currencies.includes(currency)) return json(400, { error: `Currency must be one of ${settings.currencies.join(", ")}.` }, cors);

    const allowed = await limiter.take(clientIp || "unknown");
    if (!allowed.ok) return json(429, { error: "Too many payment sessions from this address. Try again in a few minutes." }, { ...cors, "retry-after": String(allowed.retryAfter || 60) });

    try {
      const session = await createWidgetUrl(env, { address, amount, currency, referrerDomain: new URL(origin).hostname, userIp: clientIp }, { fetch: deps.fetch, now: deps.now });
      return json(200, { widgetUrl: session.widgetUrl, provider: status.provider, ...(session.expiresAt ? { expiresAt: session.expiresAt } : {}) }, cors);
    } catch (error) {
      // The provider's reply can echo what was sent; log only the reason.
      log(`session failed: ${error instanceof ProviderError ? `${error.code}: ${error.message}` : "unexpected error"}`);
      if (error instanceof ProviderError && error.code === "not-implemented") return json(501, { error: "Card payments are not set up on this server yet." }, cors);
      if (error instanceof ProviderError && error.code === "not-configured") return json(503, { error: "Card payments are not set up on this server yet." }, cors);
      return json(502, { error: "The payment provider did not answer. Try again in a minute." }, cors);
    }
  };
}
