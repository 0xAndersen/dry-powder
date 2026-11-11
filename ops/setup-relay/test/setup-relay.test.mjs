// The set-up relay's two host entries over real requests: the Worker (worker.mjs) and plain Node (server.mjs), with a
// fake chain in place of an RPC (its factory has a message of its own; the relay checks whatever setupMessage returns).
// CORS, the client IP each one trusts, the body cap, a live (non-test) deployment, and refusing to start
// half-configured. The handler itself is tested in keeper/test/setup-relay.test.mjs.
//   node --test ops/setup-relay/test/*.test.mjs        (needs `npm ci` in keeper/, for viem)
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { relayFromEnv } from "../../../keeper/src/setup-relay.mjs";
import { startServer } from "../server.mjs";
import { makeWorker } from "../worker.mjs";

// viem from keeper/node_modules, the copy the handler uses.
const keeperRequire = createRequire(new URL("../../../keeper/package.json", import.meta.url));
const { keccak256, recoverMessageAddress, toHex } = keeperRequire("viem");
const { privateKeyToAccount } = keeperRequire("viem/accounts");

const APP = "https://you.github.io";
const FACTORY = "0x000000000000000000000000000000000000FaC7";
const ENV = { CHAIN_ID: "5042002", AGENT_FACTORY_ADDRESS: FACTORY, USDC_ADDRESS: "0x0000000000000000000000000000000000005dC0", COLLATERAL: "test", ALLOWED_ORIGINS: APP };
const throwaway = (label) => privateKeyToAccount(keccak256(toHex(`dry-powder ops relay test ${label}`)));
/** The fake factory's setupMessage: bytes that bind every parameter and the nonce. */
const fakeMessage = (p, nonce) => toHex(`fake set-up ${JSON.stringify([p.owner, p.agent, String(p.expiry), Number(p.maxLeverage), String(p.maxMargin), String(nonce), String(p.deadline)])}`);
const quiet = () => undefined;

/** The factory in memory: checks the signature at the owner's nonce, as the contract does. */
function fakeChain() {
  const nonces = new Map();
  const sent = { setups: 0, mints: 0, gas: 0 };
  const fees = { maxFeePerGas: 40_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n };
  return {
    sent,
    relayer: "0x000000000000000000000000000000000000bEe1",
    fees: async () => fees,
    nonce: async (owner) => nonces.get(owner.toLowerCase()) ?? 0n,
    setupMessage: async (s, nonce) => fakeMessage(s, nonce),
    accountOf: async () => null,
    policy: async () => ({ expiry: 0n, maxLeverage: 0, maxMargin: 0n }),
    hasCode: async () => false,
    balance: async () => 10n ** 19n,
    collateral: async () => 0n,
    venueMaxLeverage: async () => 1000,
    async simulateSetup(s) {
      const nonce = nonces.get(s.owner.toLowerCase()) ?? 0n;
      const signer = await recoverMessageAddress({ message: { raw: fakeMessage(s, nonce) }, signature: s.signature });
      if (signer !== s.owner) throw Object.assign(new Error("reverted"), { data: { errorName: "InvalidSignature" } });
      return { gas: 2_000_000n, ...fees };
    },
    async sendSetup(s, { value }) {
      sent.setups += 1;
      nonces.set(s.owner.toLowerCase(), (nonces.get(s.owner.toLowerCase()) ?? 0n) + 1n);
      return { hash: `0x${"a".repeat(64)}`, ok: true, cost: 36_000_000_000_000_000n + value, account: "0x00000000000000000000000000000000000Acc01" };
    },
    async mint() {
      sent.mints += 1;
      return { hash: `0x${"b".repeat(64)}`, ok: true, cost: 1_000_000_000_000_000n };
    },
    async sendGas() {
      sent.gas += 1;
      return { hash: `0x${"c".repeat(64)}`, ok: true, cost: 0n };
    },
  };
}

async function setupBody(owner, nonce = 0n) {
  const now = Math.floor(Date.now() / 1000);
  const p = { owner: owner.address, agent: throwaway(`key ${Math.random()}`).address, expiry: BigInt(now + 86_400), maxLeverage: 100, maxMargin: 1_000_000_000n, deadline: BigInt(now + 600) };
  const signature = await owner.signMessage({ message: { raw: fakeMessage(p, nonce) } });
  return { ...p, expiry: String(p.expiry), maxMargin: String(p.maxMargin), deadline: String(p.deadline), signature };
}

const postReq = (url, body, headers = {}) => new Request(url, { method: "POST", headers: { origin: APP, "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

test("Worker: health, CORS for the app only, a set-up with its practice dollars, and the per-IP limit on CF-Connecting-IP", async () => {
  const chain = fakeChain();
  const worker = makeWorker({ chain, log: quiet });
  const env = { ...ENV };
  const health = await worker.fetch(new Request("https://relay.example/setup/health", { headers: { origin: APP } }), env);
  assert.equal(health.status, 200);
  assert.equal(health.headers.get("access-control-allow-origin"), APP);
  const info = await health.json();
  assert.equal(info.ok, true);
  assert.equal(info.factory, FACTORY);
  assert.equal(info.practiceDollars, "10000");
  assert.equal(info.agentGas, "0.02");

  const pre = await worker.fetch(new Request("https://relay.example/setup", { method: "OPTIONS", headers: { origin: APP } }), env);
  assert.equal(pre.status, 204);
  const evil = await worker.fetch(postReq("https://relay.example/setup", {}, { origin: "https://evil.example" }), env);
  assert.equal(evil.status, 403);
  assert.equal(evil.headers.get("access-control-allow-origin"), null);

  const owner = throwaway("worker owner");
  const ok = await worker.fetch(postReq("https://relay.example/setup", await setupBody(owner), { "cf-connecting-ip": "198.51.100.1" }), env);
  assert.equal(ok.status, 200);
  const done = await ok.json();
  assert.equal(done.ok, true);
  assert.equal(done.practice.minted, "10000");
  assert.equal(chain.sent.setups, 1);

  // Five an hour per client IP, as Cloudflare reports it; X-Forwarded-For is not the Worker's to trust.
  for (let i = 0; i < 4; i += 1) {
    const r = await worker.fetch(postReq("https://relay.example/setup", await setupBody(throwaway(`worker ip ${i}`)), { "cf-connecting-ip": "198.51.100.1", "x-forwarded-for": `10.0.0.${i}` }), env);
    assert.equal(r.status, 200, `request ${i + 2}`);
  }
  const sixth = await worker.fetch(postReq("https://relay.example/setup", await setupBody(throwaway("worker ip 6")), { "cf-connecting-ip": "198.51.100.1", "x-forwarded-for": "10.0.0.99" }), env);
  assert.equal(sixth.status, 429);
  assert.ok(Number(sixth.headers.get("retry-after")) > 0);
  const other = await worker.fetch(postReq("https://relay.example/setup", await setupBody(throwaway("worker ip 7")), { "cf-connecting-ip": "198.51.100.2" }), env);
  assert.equal(other.status, 200);
});

test("Worker: a Workers rate-limiting binding replaces the per-isolate IP count; half-configured is a 503", async () => {
  const keys = [];
  const env = { ...ENV, RATE_LIMITER: { limit: async ({ key }) => (keys.push(key), { success: keys.length < 2 }) } };
  const worker = makeWorker({ chain: fakeChain(), log: quiet });
  assert.equal((await worker.fetch(postReq("https://relay.example/setup", await setupBody(throwaway("binding 1")), { "cf-connecting-ip": "203.0.113.1" }), env)).status, 200);
  const limited = await worker.fetch(postReq("https://relay.example/setup", await setupBody(throwaway("binding 2")), { "cf-connecting-ip": "203.0.113.1" }), env);
  assert.equal(limited.status, 429);
  assert.deepEqual(keys, ["203.0.113.1", "203.0.113.1"]);

  const broken = makeWorker({ log: quiet });
  const res = await broken.fetch(new Request("https://relay.example/setup/health"), { ...ENV, RPC_URL: "https://rpc.example" });
  assert.equal(res.status, 503, "no RELAYER_KEY");
  assert.equal((await res.json()).code, "not-configured");
  assert.throws(() => relayFromEnv({ RPC_URL: "https://rpc.example", RELAYER_KEY: `0x${"1".repeat(64)}` }), /AGENT_FACTORY_ADDRESS/);
  assert.throws(() => relayFromEnv({ ...ENV, RELAYER_KEY: "0x1234" }), /RELAYER_KEY/);
});

test("Node: the same handler over HTTP, the 2 KB cap, X-Forwarded-For only with TRUST_PROXY, and a live deployment", async (t) => {
  const chain = fakeChain();
  const server = startServer({ env: { ...ENV, TRUST_PROXY: "1", PORT: "0" }, port: 0, deps: { chain, log: quiet } });
  t.after(() => server.close());
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${server.address().port}`;

  const health = await fetch(`${base}/setup/health`, { headers: { origin: APP } });
  assert.equal(health.status, 200);
  assert.equal(health.headers.get("access-control-allow-origin"), APP);
  assert.equal((await health.json()).ok, true);
  const pre = await fetch(`${base}/setup`, { method: "OPTIONS", headers: { origin: APP, "access-control-request-method": "POST" } });
  assert.equal(pre.status, 204);

  const big = await fetch(`${base}/setup`, { method: "POST", headers: { origin: APP, "content-type": "application/json" }, body: JSON.stringify({ pad: "x".repeat(4_000) }) });
  assert.equal(big.status, 413);

  const post = async (body, headers = {}) => {
    const r = await fetch(`${base}/setup`, { method: "POST", headers: { origin: APP, "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  const first = await post(await setupBody(throwaway("node owner")), { "x-forwarded-for": "10.9.9.9, 198.51.100.40" });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  // The proxy's view of the client (the last hop) is what counts: five from 198.51.100.40, then 429, whatever the
  // client puts to the left of it or in a CF-Connecting-IP of its own (only the Worker reads that header).
  for (let i = 0; i < 4; i += 1) assert.equal((await post(await setupBody(throwaway(`node ip ${i}`)), { "x-forwarded-for": `10.0.0.${i}, 198.51.100.40`, "cf-connecting-ip": `10.9.0.${i}` })).status, 200);
  assert.equal((await post(await setupBody(throwaway("node ip 6")), { "x-forwarded-for": "198.51.100.40" })).status, 429);
  assert.equal((await post(await setupBody(throwaway("node ip 6b")), { "x-forwarded-for": "10.0.0.77, 198.51.100.40", "cf-connecting-ip": "10.9.0.77" })).status, 429);
  assert.equal((await post(await setupBody(throwaway("node ip 7")), { "x-forwarded-for": "198.51.100.41" })).status, 200);

  // Live collateral: no practice dollars, and no gas for the key by default.
  const live = startServer({ env: { ...ENV, COLLATERAL: "usdc", PRACTICE_DOLLARS: "10000" }, port: 0, deps: { chain: fakeChain(), log: quiet } });
  t.after(() => live.close());
  await new Promise((r) => live.once("listening", r));
  const liveBase = `http://127.0.0.1:${live.address().port}`;
  const liveHealth = await (await fetch(`${liveBase}/setup/health`)).json();
  assert.equal(liveHealth.practiceDollars, "0");
  assert.equal(liveHealth.agentGas, "0");
  const liveSetup = await fetch(`${liveBase}/setup`, { method: "POST", headers: { origin: APP, "content-type": "application/json" }, body: JSON.stringify(await setupBody(throwaway("live owner"))) });
  assert.equal(liveSetup.status, 200);
  assert.equal((await liveSetup.json()).practice, null);
});
