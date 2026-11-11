// The card-payment session server: CORS for the app's origin only, input checks, the per-IP rate limit, the
// provider call (Transak, against a fake upstream) and both entry points.
//   node --test ops/onramp-session/test/
import assert from "node:assert/strict";
import test from "node:test";
import { createHandler, dollars, memoryLimiter } from "../handler.mjs";
import { resetProviderCache } from "../providers.mjs";
import { startServer } from "../server.mjs";
import worker from "../worker.mjs";

const APP = "https://you.github.io";
const ADDRESS = "0x00000000000000000000000000000000000000AB";
const ENV = { ONRAMP_PROVIDER: "transak", TRANSAK_API_KEY: "pk-test", TRANSAK_API_SECRET: "sk-test", ALLOWED_ORIGINS: `${APP}, http://127.0.0.1:8688/`, RATE_LIMIT: "3" };
const WIDGET = "https://global.transak.com/?apiKey=pk-test&sessionId=s-1";

/** A fake Transak: the token endpoint, then the session endpoint. Records what it was sent. */
function fakeTransak({ sessionStatus = 200 } = {}) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) });
    if (String(url).endsWith("/partners/api/v2/refresh-token")) return Response.json({ data: { accessToken: "token-1", expiresAt: Math.floor(Date.now() / 1000) + 86_400 } });
    if (String(url).endsWith("/api/v2/auth/session")) return sessionStatus === 200 ? Response.json({ data: { widgetUrl: WIDGET } }) : Response.json({ error: "boom", echo: ADDRESS }, { status: sessionStatus });
    return new Response("not found", { status: 404 });
  };
  return { fetch, calls };
}

const post = (body, { origin = APP, type = "application/json" } = {}) =>
  new Request("https://pay.example/session", { method: "POST", headers: { origin, "content-type": type }, body: typeof body === "string" ? body : JSON.stringify(body) });
const get = (path = "/session", origin = APP) => new Request(`https://pay.example${path}`, { headers: origin ? { origin } : {} });
const quiet = () => undefined;

test.beforeEach(() => resetProviderCache());

test("only the app's origin gets an answer, with CORS headers; the health check answers anyone", async () => {
  const handle = createHandler(ENV, { log: quiet });
  const ok = await handle(get());
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("access-control-allow-origin"), APP);
  assert.equal(ok.headers.get("vary"), "origin");
  assert.deepEqual(await ok.json(), { provider: "transak", minAmount: 10, maxAmount: 5000, currencies: ["USD"] });
  // A trailing slash in ALLOWED_ORIGINS does not matter.
  assert.equal((await handle(get("/session", "http://127.0.0.1:8688"))).status, 200);
  for (const origin of ["https://evil.example", "https://you.github.io.evil.example", "null", ""]) {
    const refused = await handle(get("/session", origin));
    assert.equal(refused.status, 403, origin);
    assert.equal(refused.headers.get("access-control-allow-origin"), null);
  }
  const preflight = await handle(new Request("https://pay.example/session", { method: "OPTIONS", headers: { origin: APP, "access-control-request-method": "POST" } }));
  assert.equal(preflight.status, 204);
  assert.match(preflight.headers.get("access-control-allow-methods"), /POST/);
  const health = await handle(get("/health", ""));
  assert.deepEqual(await health.json(), { ok: true, provider: "transak", ready: true });
});

test("a purchase becomes a Transak session for that address, on the app's domain, for the buyer's IP", async () => {
  const transak = fakeTransak();
  const handle = createHandler(ENV, { fetch: transak.fetch, log: quiet });
  const res = await handle(post({ address: ADDRESS, amount: "250.00", currency: "USD" }), { clientIp: "203.0.113.7" });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.widgetUrl, WIDGET);
  assert.equal(body.provider, "transak");
  assert.ok(body.expiresAt > Date.now() / 1000);
  const [token, session] = transak.calls;
  assert.equal(token.url, "https://api.transak.com/partners/api/v2/refresh-token");
  assert.equal(token.headers["api-secret"], "sk-test");
  assert.deepEqual(token.body, { apiKey: "pk-test" });
  assert.equal(session.url, "https://api-gateway.transak.com/api/v2/auth/session");
  assert.equal(session.headers["access-token"], "token-1");
  assert.equal(session.headers["x-user-ip"], "203.0.113.7");
  assert.deepEqual(session.body.widgetParams, {
    apiKey: "pk-test",
    referrerDomain: "you.github.io",
    productsAvailed: "BUY",
    cryptoCurrencyCode: "USDC",
    network: "arc",
    walletAddress: ADDRESS,
    disableWalletAddressForm: true,
    fiatAmount: 250,
    fiatCurrency: "USD",
  });
  // The secret never comes back to the browser.
  assert.doesNotMatch(JSON.stringify(body), /sk-test|token-1/);
  // The access token is reused for the next session.
  await handle(post({ address: ADDRESS, amount: 50 }), { clientIp: "203.0.113.7" });
  assert.equal(transak.calls.filter((c) => c.url.endsWith("refresh-token")).length, 1);
});

test("a token another instance invalidated is refreshed once, then the session goes through", async () => {
  const calls = [];
  let tokens = 0;
  let sessions = 0;
  const fetch = async (url, init) => {
    calls.push({ url: String(url), token: init.headers["access-token"] });
    if (String(url).endsWith("refresh-token")) return Response.json({ data: { accessToken: `token-${++tokens}`, expiresAt: Math.floor(Date.now() / 1000) + 86_400 } });
    // The first session call is refused: its token was replaced by another instance's refresh.
    return ++sessions === 1 ? Response.json({ error: { statusCode: 401 } }, { status: 401 }) : Response.json({ data: { widgetUrl: WIDGET } });
  };
  const handle = createHandler(ENV, { fetch, log: quiet });
  const res = await handle(post({ address: ADDRESS, amount: "50" }));
  assert.equal(res.status, 200);
  assert.deepEqual(
    calls.map((c) => c.token ?? "refresh"),
    ["refresh", "token-1", "refresh", "token-2"],
  );
});

test("staging uses Transak's staging hosts", async () => {
  const transak = fakeTransak();
  const handle = createHandler({ ...ENV, TRANSAK_ENV: "staging" }, { fetch: transak.fetch, log: quiet });
  assert.equal((await handle(post({ address: ADDRESS, amount: "20" }))).status, 200);
  assert.deepEqual(
    transak.calls.map((c) => new URL(c.url).host),
    ["api-stg.transak.com", "api-gateway-stg.transak.com"],
  );
});

test("bad input is refused before anything reaches the provider", async () => {
  const transak = fakeTransak();
  const handle = createHandler(ENV, { fetch: transak.fetch, log: quiet });
  const cases = [
    [post({ address: "0x1234", amount: "50" }), 400, /Address/],
    [post({ address: ADDRESS, amount: "5" }), 400, /between \$10\.00 and \$5000\.00/],
    [post({ address: ADDRESS, amount: "50.001" }), 400, /dollar amount/],
    [post({ address: ADDRESS, amount: "50", currency: "BTC" }), 400, /Currency/],
    [post("{not json"), 400, /valid JSON/],
    [post({ address: ADDRESS, amount: "50" }, { type: "text/plain" }), 415, /JSON/],
    [post({ address: ADDRESS, amount: "50", pad: "x".repeat(3_000) }), 413, /too large/],
    [new Request("https://pay.example/session", { method: "PUT", headers: { origin: APP } }), 405, /GET or POST/],
  ];
  for (const [request, status, message] of cases) {
    const res = await handle(request);
    assert.equal(res.status, status);
    assert.match((await res.json()).error, message);
  }
  assert.equal(transak.calls.length, 0);
});

test("sessions are rate-limited per client IP", async () => {
  let now = 1_000_000;
  const handle = createHandler(ENV, { fetch: fakeTransak().fetch, log: quiet, now: () => now });
  for (let i = 0; i < 3; i++) assert.equal((await handle(post({ address: ADDRESS, amount: "50" }), { clientIp: "198.51.100.1" })).status, 200);
  const limited = await handle(post({ address: ADDRESS, amount: "50" }), { clientIp: "198.51.100.1" });
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("retry-after"), "600");
  // Someone else is not affected; the same client is again after the window.
  assert.equal((await handle(post({ address: ADDRESS, amount: "50" }), { clientIp: "198.51.100.2" })).status, 200);
  now += 600_001;
  assert.equal((await handle(post({ address: ADDRESS, amount: "50" }), { clientIp: "198.51.100.1" })).status, 200);
  const limiter = memoryLimiter(1, 1_000, () => 0);
  assert.equal((await limiter.take("a")).ok, true);
  assert.equal((await limiter.take("a")).ok, false);
});

test("a missing secret, a provider error and the unfinished Kit call fail cleanly, without leaking details", async () => {
  const logs = [];
  const missing = createHandler({ ...ENV, TRANSAK_API_SECRET: "" }, { log: (line) => logs.push(line) });
  assert.equal((await missing(get())).status, 503);
  assert.equal((await missing(post({ address: ADDRESS, amount: "50" }))).status, 503);
  const failing = createHandler(ENV, { fetch: fakeTransak({ sessionStatus: 500 }).fetch, log: (line) => logs.push(line) });
  const res = await failing(post({ address: ADDRESS, amount: "50" }));
  assert.equal(res.status, 502);
  assert.equal((await res.json()).error, "The payment provider did not answer. Try again in a minute.");
  assert.ok(logs.every((line) => !line.includes(ADDRESS)), "the address is never logged");
  const kit = createHandler({ ONRAMP_PROVIDER: "arc-onramp-kit", CIRCLE_API_KEY: "x", ALLOWED_ORIGINS: APP }, { log: quiet });
  assert.equal((await kit(get())).status, 501);
  assert.equal((await kit(post({ address: ADDRESS, amount: "50" }))).status, 501);
  const none = createHandler({ ALLOWED_ORIGINS: APP }, { log: quiet });
  assert.equal((await none(get())).status, 503);
});

test("dollar amounts are normalised to cents", () => {
  assert.equal(dollars("250"), "250.00");
  assert.equal(dollars(99.5), "99.50");
  assert.equal(dollars("1e3"), null);
  assert.equal(dollars("-5"), null);
  assert.equal(dollars(null), null);
});

test("the Worker entry passes Cloudflare's client IP and uses a rate-limit binding when there is one", async () => {
  const seen = [];
  const env = { ...ENV, RATE_LIMITER: { limit: async ({ key }) => (seen.push(key), { success: false }) } };
  const res = await worker.fetch(new Request("https://pay.example/", { method: "POST", headers: { origin: APP, "content-type": "application/json", "cf-connecting-ip": "192.0.2.9" }, body: JSON.stringify({ address: ADDRESS, amount: "50" }) }), env);
  assert.equal(res.status, 429);
  assert.deepEqual(seen, ["192.0.2.9"]);
  const info = await worker.fetch(get("/"), env);
  assert.equal(info.status, 200);
});

test("the Node entry serves the same handler over HTTP", async () => {
  const transak = fakeTransak();
  const server = startServer({ env: ENV, port: 0, deps: { fetch: transak.fetch, log: quiet } });
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const info = await fetch(`${base}/session`, { headers: { origin: APP } });
    assert.equal(info.status, 200);
    assert.equal(info.headers.get("access-control-allow-origin"), APP);
    const res = await fetch(`${base}/session`, { method: "POST", headers: { origin: APP, "content-type": "application/json" }, body: JSON.stringify({ address: ADDRESS, amount: "75" }) });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).widgetUrl, WIDGET);
    assert.equal(transak.calls.at(-1).headers["x-user-ip"], "127.0.0.1");
    const big = await fetch(`${base}/session`, { method: "POST", headers: { origin: APP, "content-type": "application/json" }, body: "x".repeat(5_000) });
    assert.equal(big.status, 413);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
