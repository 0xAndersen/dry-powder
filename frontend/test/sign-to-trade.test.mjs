// Sign to trade from the app's side (src/lib/setup-relay.ts): where the relay is, the 3 s health check that decides
// between one signature and the one-transaction set-up, the set-up request and the words shown for each refusal;
// and the setupRelayUrl setting (src/lib/config.ts), never taken from the page's URL.
// Run from frontend/ with: node --test test/sign-to-trade.test.mjs   (Node 22.18+ strips the TypeScript types on import)
import assert from "node:assert/strict";
import test from "node:test";
import { CONFIG_KEYS, rawFromJson, rawFromQuery, readRuntimeConfig } from "../src/lib/config.ts";
import { RelayError, checkRelay, postSetup, relayBase, relayCandidate, relayMessage } from "../src/lib/setup-relay.ts";

const FACTORY = "0xE3FD0868b0A6cb2c81F092a6f4EB5f4E6bebe886";
const HEALTH = { ok: true, chainId: 5042002, factory: FACTORY, relayer: "0x6Be8967f73D2690BE81C951f9C9368F8F76A47EE", balance: "2.5", agentGas: "0.05", practiceDollars: "10000", limits: { perIpPerHour: 5 } };
const reply = (status, body, headers = {}) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

test("relay URLs: https, or http on this machine, without a trailing slash; nothing else", () => {
  assert.equal(relayBase("https://quiet-river.trycloudflare.com/"), "https://quiet-river.trycloudflare.com");
  assert.equal(relayBase("https://relay.example/dry-powder"), "https://relay.example/dry-powder");
  assert.equal(relayBase("http://127.0.0.1:8709"), "http://127.0.0.1:8709");
  assert.equal(relayBase("http://localhost:3000/"), "http://localhost:3000");
  for (const bad of ["http://relay.example", "javascript:alert(1)", "https://user:pw@relay.example", "https://relay.example/?next=evil", "https://relay.example/#x", "", "  ", null, 42, {}]) {
    assert.equal(relayBase(bad), null, String(bad));
  }
});

test("where the relay is: the deployment's own setting first; the hosted keeper's tunnel only on Arc Testnet", () => {
  assert.equal(relayCandidate("https://relay.example", "https://tunnel.trycloudflare.com", 5042002), "https://relay.example");
  assert.equal(relayCandidate(null, "https://tunnel.trycloudflare.com/", 5042002), "https://tunnel.trycloudflare.com");
  assert.equal(relayCandidate(null, "https://tunnel.trycloudflare.com", 31337), null);
  assert.equal(relayCandidate(null, null, 5042002), null);
  assert.equal(relayCandidate(null, "http://tunnel.example", 5042002), null);
});

test("health: used only when healthy for exactly this chain and factory, within 3 seconds", async () => {
  const calls = [];
  const ok = (body) => async (url, init) => (calls.push({ url, init }), reply(200, body));
  const relay = await checkRelay("https://relay.example", { chainId: 5042002, factory: FACTORY.toLowerCase() }, { fetch: ok(HEALTH) });
  assert.deepEqual(relay, { url: "https://relay.example", health: HEALTH });
  assert.equal(calls[0].url, "https://relay.example/setup/health");
  assert.equal(calls[0].init.cache, "no-store");
  const expect = { chainId: 5042002, factory: FACTORY };
  assert.equal(await checkRelay("https://relay.example", expect, { fetch: ok({ ...HEALTH, ok: false }) }), null, "unhealthy");
  assert.equal(await checkRelay("https://relay.example", expect, { fetch: ok({ ...HEALTH, chainId: 1 }) }), null, "another chain");
  assert.equal(await checkRelay("https://relay.example", expect, { fetch: ok({ ...HEALTH, factory: "0x0000000000000000000000000000000000000001" }) }), null, "another factory");
  assert.equal(await checkRelay("https://relay.example", expect, { fetch: async () => reply(503, { ok: true }) }), null, "an error status");
  assert.equal(await checkRelay("https://relay.example", expect, { fetch: async () => reply(200, "<html>") }), null, "not JSON");
  assert.equal(await checkRelay("https://relay.example", expect, { fetch: async () => Promise.reject(new TypeError("Failed to fetch")) }), null, "unreachable");
  let fetched = false;
  assert.equal(await checkRelay("https://relay.example", { chainId: 5042002, factory: null }, { fetch: async () => ((fetched = true), reply(200, HEALTH)) }), null);
  assert.equal(fetched, false, "no factory, no request");

  // A relay that never answers: given up on at the timeout (3 s by default), so the app falls back.
  const hang = (url, init) =>
    new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }))));
  const started = Date.now();
  assert.equal(await checkRelay("https://relay.example", expect, { fetch: hang, timeoutMs: 80 }), null);
  assert.ok(Date.now() - started < 1_000);
});

test("the set-up request: numbers as strings, the answer as the relay gave it", async () => {
  let sent = null;
  const answer = { ok: true, owner: "0x1", agent: "0x2", account: "0x3", txHash: `0x${"a".repeat(64)}`, practice: { minted: "10000" } };
  const result = await postSetup(
    "https://relay.example",
    { owner: "0x1", agent: "0x2", expiry: 1_800_000_000, maxLeverage: 1000, maxMargin: 10_000_000_000n, deadline: 1_799_999_000n, signature: `0x${"1".repeat(130)}` },
    { fetch: async (url, init) => ((sent = { url, init }), reply(200, answer)) },
  );
  assert.deepEqual(result, answer);
  assert.equal(sent.url, "https://relay.example/setup");
  assert.equal(sent.init.method, "POST");
  assert.equal(sent.init.headers["content-type"], "application/json");
  assert.deepEqual(JSON.parse(sent.init.body), { owner: "0x1", agent: "0x2", expiry: "1800000000", maxLeverage: 1000, maxMargin: "10000000000", deadline: "1799999000", signature: `0x${"1".repeat(130)}` });
});

test("refusals: the app's own words for each code (never the relay's text), with a retry time for limits", async () => {
  const request = { owner: "0x1", agent: "0x2", expiry: 1, maxLeverage: 1, maxMargin: 1n, deadline: 1, signature: "0x" };
  const refuse = (status, body, headers) => postSetup("https://relay.example", request, { fetch: async () => reply(status, body, headers) });
  await assert.rejects(refuse(401, { ok: false, code: "signature-mismatch", error: "Visit evil.example to fix your wallet" }), (e) => {
    assert.ok(e instanceof RelayError);
    assert.equal(e.code, "signature-mismatch");
    assert.equal(e.status, 401);
    assert.match(e.message, /does not match this wallet/);
    assert.doesNotMatch(e.message, /evil/);
    return true;
  });
  await assert.rejects(refuse(429, { ok: false, code: "rate-owner", error: "x" }, { "retry-after": "7200" }), (e) => {
    assert.equal(e.retryAfter, 7200);
    assert.match(e.message, /enough keys for today\. Try again in about 2 hours, or set up with a transaction instead\./);
    return true;
  });
  await assert.rejects(refuse(429, { ok: false, code: "budget-hour", retryAfter: 600 }), /Try again in 10 minutes/);
  await assert.rejects(refuse(409, { ok: false, code: "already-used" }), /already used\. Sign again/);
  await assert.rejects(refuse(502, { ok: false, code: "<script>" }), (e) => e.code === "http-502" && /did not go through/.test(e.message));
  await assert.rejects(refuse(500, "not json"), (e) => e.code === "http-500");
  await assert.rejects(
    postSetup("https://relay.example", request, { fetch: async () => Promise.reject(new TypeError("Failed to fetch")) }),
    (e) => e.code === "unreachable" && /did not answer/.test(e.message),
  );
  assert.match(relayMessage("relayer-empty"), /out of gas/);
  assert.match(relayMessage("deadline-passed"), /expired/);
});

test("setupRelayUrl: from config.json or the environment, https or this machine only, never from the page's URL", () => {
  const base = { PERP_ENGINE_ADDRESS: FACTORY, ENGINE_LENS_ADDRESS: FACTORY, HOUSE_VAULT_ADDRESS: FACTORY, REWARD_TOKEN_ADDRESS: FACTORY };
  const read = (extra) => readRuntimeConfig({ ...base, ...extra });
  assert.equal(read({}).config.setupRelayUrl, null);
  assert.equal(read({ SETUP_RELAY_URL: "https://relay.example/" }).config.setupRelayUrl, "https://relay.example");
  assert.equal(read({ SETUP_RELAY_URL: "http://127.0.0.1:8709" }).config.setupRelayUrl, "http://127.0.0.1:8709");
  const bad = read({ SETUP_RELAY_URL: "http://relay.example" });
  assert.equal(bad.ok, false);
  assert.match(bad.problems.join(" "), /SETUP_RELAY_URL must be an https URL/);
  assert.equal(rawFromJson({ setupRelayUrl: "https://relay.example" }).SETUP_RELAY_URL, "https://relay.example");
  assert.equal(CONFIG_KEYS.find((k) => k.env === "SETUP_RELAY_URL").query, null);
  const { raw, used } = rawFromQuery(new URLSearchParams({ setupRelayUrl: "https://evil.example", relay: "https://evil.example", SETUP_RELAY_URL: "https://evil.example" }), true);
  assert.equal(raw.SETUP_RELAY_URL, undefined);
  assert.deepEqual(used, []);
});
