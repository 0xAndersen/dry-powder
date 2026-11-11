// The one-signature set-up relay (src/setup-relay.mjs) against a fake chain that checks signatures the way
// AgentAccountFactory does: input checks, the off-chain signer check before any gas, error codes, CORS, the client IP,
// the rate limits and the gas budget, practice dollars once per owner, and the front-run case. The fake factory has a
// message of its own: the relay checks whatever the factory's setupMessage returns, so these tests do not depend on
// its words (the anvil test uses the real contract's).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import test from "node:test";
import { getAddress, keccak256, parseEther, recoverMessageAddress, toHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  clientIpOf,
  createSetupRelay,
  gasBudget,
  ipKey,
  isRelayPath,
  nodeServe,
  normalizeSignature,
  originAllowed,
  parseSetup,
  readRelaySettings,
  trustedHops,
  windowLimiter,
} from "../src/setup-relay.mjs";

const fixture = JSON.parse(readFileSync(new URL("../../contracts/test/fixtures/agent-setup-vectors.json", import.meta.url), "utf8"));
const APP = "https://you.github.io";
const FACTORY = "0x00000000000000000000000000000000000FAC70";
const USDC = "0x0000000000000000000000000000000000005DC0";
const throwaway = (label) => privateKeyToAccount(keccak256(toHex(`dry-powder relay test ${label}`)));
const T0 = Date.UTC(2026, 10, 11, 12, 0, 0);
const quiet = () => undefined;

/** The fake factory's setupMessage: any bytes that bind every parameter, the chain, the factory and the nonce. */
const fakeMessage = (settings, p, nonce) =>
  toHex(`fake set-up ${JSON.stringify([settings.chainId, settings.factory, p.owner, p.agent, String(p.expiry), Number(p.maxLeverage), String(p.maxMargin), String(nonce), String(p.deadline)])}`);

function settingsFor(env = {}) {
  return readRelaySettings({ CHAIN_ID: "5042002", AGENT_FACTORY_ADDRESS: FACTORY, USDC_ADDRESS: USDC, COLLATERAL: "test", APP_URL: `${APP}/dry-powder/`, ...env });
}

/** The factory, the accounts, balances and the token, in memory. Records every call that would cost gas. */
function fakeChain(settings, clock) {
  const state = { nonces: new Map(), accounts: new Map(), policies: new Map(), gas: new Map(), collateral: new Map(), relayer: parseEther("5"), maxLeverage: 1000 };
  const calls = { simulate: 0, sendSetup: [], mint: [], sendGas: [], reads: 0 };
  const lc = (a) => a.toLowerCase();
  const revert = (errorName) => Object.assign(new Error(`The contract function reverted: ${errorName}()`), { data: { errorName } });
  const fees = { maxFeePerGas: 40_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n };
  const chain = {
    relayer: "0x000000000000000000000000000000000000bEe1",
    state,
    calls,
    simulateError: null,
    async fees() {
      return fees;
    },
    async nonce(owner) {
      calls.reads += 1;
      return state.nonces.get(lc(owner)) ?? 0n;
    },
    async setupMessage(s, nonce) {
      return fakeMessage(settings, s, nonce);
    },
    async accountOf(owner) {
      return state.accounts.get(lc(owner)) ?? null;
    },
    async policy(account, agent) {
      return state.policies.get(`${lc(account)}:${lc(agent)}`) ?? { expiry: 0n, maxLeverage: 0, maxMargin: 0n };
    },
    async hasCode() {
      return false;
    },
    async balance(address) {
      if (lc(address) === lc(chain.relayer)) return state.relayer;
      return state.gas.get(lc(address)) ?? 0n;
    },
    async collateral(account) {
      return state.collateral.get(lc(account)) ?? 0n;
    },
    async venueMaxLeverage() {
      return state.maxLeverage;
    },
    async simulateSetup(s, value) {
      calls.simulate += 1;
      if (chain.simulateError) throw chain.simulateError;
      if (Math.floor(clock() / 1000) > Number(s.deadline)) throw revert("SignatureExpired");
      const nonce = state.nonces.get(lc(s.owner)) ?? 0n;
      const signer = await recoverMessageAddress({ message: { raw: fakeMessage(settings, s, nonce) }, signature: s.signature });
      if (lc(signer) !== lc(s.owner)) throw revert("InvalidSignature");
      if (state.relayer < value) throw new Error("insufficient funds for gas * price + value");
      return { gas: 2_000_000n, ...fees };
    },
    async sendSetup(s, { value, gas }) {
      calls.sendSetup.push({ owner: s.owner, agent: s.agent, value, gas });
      const nonce = state.nonces.get(lc(s.owner)) ?? 0n;
      state.nonces.set(lc(s.owner), nonce + 1n);
      let account = state.accounts.get(lc(s.owner));
      if (!account) {
        account = `0x${keccak256(toHex(`account ${lc(s.owner)}`)).slice(26)}`;
        state.accounts.set(lc(s.owner), account);
      }
      state.policies.set(`${lc(account)}:${lc(s.agent)}`, { expiry: s.expiry, maxLeverage: s.maxLeverage, maxMargin: s.maxMargin });
      state.gas.set(lc(s.agent), (state.gas.get(lc(s.agent)) ?? 0n) + value);
      const cost = 1_800_000n * 20_000_000_000n + value;
      state.relayer -= cost;
      return { hash: `0x${"a".repeat(63)}${calls.sendSetup.length}`, ok: true, cost, account };
    },
    async mint(account, amount) {
      calls.mint.push({ account, amount });
      state.collateral.set(lc(account), (state.collateral.get(lc(account)) ?? 0n) + amount);
      return { hash: `0x${"b".repeat(63)}${calls.mint.length}`, ok: true, cost: 60_000n * 20_000_000_000n };
    },
    async sendGas(to, value) {
      calls.sendGas.push({ to, value });
      state.gas.set(lc(to), (state.gas.get(lc(to)) ?? 0n) + value);
      return { hash: `0x${"c".repeat(63)}${calls.sendGas.length}`, ok: true, cost: 21_000n * 20_000_000_000n + value };
    },
  };
  return chain;
}

function harness(env = {}, { start = T0 } = {}) {
  let t = start;
  const clock = () => t;
  const settings = settingsFor(env);
  const chain = fakeChain(settings, clock);
  const relay = createSetupRelay({ settings, chain, now: clock, log: quiet });
  return { relay, chain, settings, advance: (ms) => (t += ms), now: () => Math.floor(t / 1000) };
}

/** A signed set-up from `owner` at the chain's current nonce (or `nonce`). */
async function signed(h, owner, { agent = throwaway(`agent ${Math.random()}`).address, nonce, expiresIn = 7 * 86_400, deadlineIn = 600, maxLeverage = 1000, maxMargin = 10_000_000_000n, vZeroOne = false } = {}) {
  const now = h.now();
  const p = { owner: owner.address, agent, expiry: BigInt(now + expiresIn), maxLeverage, maxMargin, deadline: BigInt(now + deadlineIn) };
  const n = nonce ?? (h.chain.state.nonces.get(owner.address.toLowerCase()) ?? 0n);
  let signature = await owner.signMessage({ message: { raw: fakeMessage(h.settings, p, n) } });
  if (vZeroOne) signature = `${signature.slice(0, 130)}${(Number.parseInt(signature.slice(130), 16) - 27).toString(16).padStart(2, "0")}`;
  return { owner: p.owner, agent, expiry: String(p.expiry), maxLeverage, maxMargin: String(maxMargin), deadline: String(p.deadline), signature };
}

const post = (body, { origin = APP, type = "application/json", path = "/setup" } = {}) =>
  new Request(`https://relay.example${path}`, { method: "POST", headers: { origin, "content-type": type }, body: typeof body === "string" ? body : JSON.stringify(body) });
const call = async (h, body, opts = {}) => {
  const res = await h.relay.handle(post(body, opts), { clientIp: opts.ip ?? "203.0.113.9" });
  return { status: res.status, headers: res.headers, body: await res.json() };
};

// ───────────────────────────── Signatures ─────────────────────────────

test("signatures: 65 bytes only, v 0/1 becomes 27/28, a high s is folded into the low half and still recovers", async () => {
  const v = fixture.vectors[0];
  assert.equal(normalizeSignature(v.signature), v.signature.toLowerCase());
  const v01 = `${v.signature.slice(0, 130)}${(Number.parseInt(v.signature.slice(130), 16) - 27).toString(16).padStart(2, "0")}`;
  assert.equal(normalizeSignature(v01), v.signature.toLowerCase());
  // (r, n - s, v flipped) is the same signature in its other form.
  const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
  const s = BigInt(`0x${v.signature.slice(66, 130)}`);
  const vv = Number.parseInt(v.signature.slice(130), 16);
  const high = `${v.signature.slice(0, 66)}${(N - s).toString(16).padStart(64, "0")}${(vv === 27 ? 28 : 27).toString(16)}`;
  const low = normalizeSignature(high);
  assert.equal(low, v.signature.toLowerCase());
  assert.equal(await recoverMessageAddress({ message: v.message, signature: low }), v.owner);
  for (const bad of [v.signature.slice(0, 130), `${v.signature}00`, `${v.signature.slice(0, 130)}1d`, `${v.signature.slice(0, 130)}02`, "0x", 42, null, `0x${"0".repeat(130)}`]) {
    assert.equal(normalizeSignature(bad), null, String(bad).slice(0, 20));
  }
});

// ───────────────────────────── Input checks ─────────────────────────────

test("malformed requests and out-of-range set-ups are refused with a code and the field", async () => {
  const h = harness();
  const owner = throwaway("owner checks");
  const good = await signed(h, owner);
  const limits = { nowSeconds: h.now(), venueMaxLeverage: 1000, maxDeadlineSeconds: 900, maxExpirySeconds: 31 * 86_400 };
  assert.equal(parseSetup(good, limits).ok, true);
  const cases = [
    [[], "bad-request"],
    [{ ...good, owner: "0x1234" }, "bad-field", "owner"],
    [{ ...good, agent: undefined }, "bad-field", "agent"],
    [{ ...good, expiry: "1e9" }, "bad-field", "expiry"],
    [{ ...good, expiry: "-5" }, "bad-field", "expiry"],
    [{ ...good, maxLeverage: 70_000 }, "bad-field", "maxLeverage"],
    [{ ...good, maxLeverage: 1.5 }, "bad-field", "maxLeverage"],
    [{ ...good, maxMargin: 1e30 }, "bad-field", "maxMargin"],
    [{ ...good, deadline: "soon" }, "bad-field", "deadline"],
    [{ ...good, signature: good.signature.slice(0, 120) }, "bad-signature", "signature"],
    [{ ...good, agent: good.owner }, "invalid-policy"],
    [{ ...good, deadline: String(h.now() - 1) }, "deadline-passed", "deadline"],
    [{ ...good, deadline: String(h.now() + 15 * 60 + 1) }, "deadline-too-far", "deadline"],
    [{ ...good, expiry: String(h.now()) }, "invalid-policy", "expiry"],
    [{ ...good, expiry: String(h.now() + 31 * 86_400 + 1) }, "expiry-too-far", "expiry"],
    [{ ...good, maxLeverage: 0 }, "invalid-policy", "maxLeverage"],
    [{ ...good, maxLeverage: 1001 }, "leverage-too-high", "maxLeverage"],
    [{ ...good, maxMargin: "0" }, "invalid-policy", "maxMargin"],
  ];
  for (const [body, code, field] of cases) {
    const r = parseSetup(body, limits);
    assert.equal(r.ok, false, `${code} ${field ?? ""}`);
    assert.equal(r.code, code, `${code} ${field ?? ""}: got ${r.code}`);
    if (field) assert.equal(r.field, field, code);
  }
  // Exactly at the edges is allowed: a deadline 15 minutes out, an expiry 31 days out.
  assert.equal(parseSetup({ ...good, deadline: String(h.now() + 900), expiry: String(h.now() + 31 * 86_400) }, limits).ok, true);

  // Over HTTP: the venue's largest market maximum comes from the chain; nothing touches the chain for a bad request.
  h.chain.state.maxLeverage = 500;
  const tooHigh = await call(h, await signed(h, owner, { maxLeverage: 1000 }));
  assert.equal(tooHigh.status, 400);
  assert.equal(tooHigh.body.code, "leverage-too-high");
  assert.match(tooHigh.body.error, /500x/);
  assert.equal(h.chain.calls.simulate, 0);
  assert.equal(h.chain.calls.reads, 0);
});

test("a body over 2 KB, invalid JSON and a non-JSON content type are refused", async () => {
  const h = harness();
  const owner = throwaway("owner size");
  const good = await signed(h, owner);
  const big = await call(h, { ...good, padding: "x".repeat(2_100) });
  assert.equal(big.status, 413);
  assert.equal(big.body.code, "too-large");
  assert.equal((await call(h, "{not json")).body.code, "bad-json");
  const plain = await call(h, JSON.stringify(good), { type: "text/plain" });
  assert.equal(plain.status, 415);
  assert.equal(h.chain.calls.sendSetup.length, 0);
});

// ───────────────────────────── CORS ─────────────────────────────

test("CORS: only the app's origin (from appUrl), localhost with DEV; preflight; health answers anyone", async () => {
  const h = harness();
  const owner = throwaway("owner cors");
  const body = await signed(h, owner);
  for (const origin of ["https://evil.example", "https://you.github.io.evil.example", "http://you.github.io", "null", ""]) {
    const r = await call(h, body, { origin });
    assert.equal(r.status, 403, origin);
    assert.equal(r.headers.get("access-control-allow-origin"), null, origin);
  }
  assert.equal(h.chain.calls.reads, 0);
  const pre = await h.relay.handle(new Request("https://relay.example/setup", { method: "OPTIONS", headers: { origin: APP, "access-control-request-method": "POST" } }));
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get("access-control-allow-origin"), APP);
  assert.match(pre.headers.get("access-control-allow-methods"), /POST/);
  assert.match(pre.headers.get("access-control-allow-headers"), /content-type/);
  const evilPre = await h.relay.handle(new Request("https://relay.example/setup", { method: "OPTIONS", headers: { origin: "https://evil.example" } }));
  assert.equal(evilPre.status, 403);

  // Localhost only with DEV, any port, http only.
  const s = settingsFor();
  assert.equal(originAllowed(s, "http://localhost:3000"), false);
  const dev = settingsFor({ DEV: "1" });
  for (const o of ["http://localhost:3000", "http://127.0.0.1:8708", "http://localhost"]) assert.equal(originAllowed(dev, o), true, o);
  for (const o of ["https://localhost.evil.example", "http://localhost.evil.example:80", "http://10.0.0.1:3000"]) assert.equal(originAllowed(dev, o), false, o);
  // ALLOWED_ORIGINS adds origins; a trailing slash does not matter.
  assert.equal(originAllowed(settingsFor({ ALLOWED_ORIGINS: "https://app.example/, https://b.example" }), "https://app.example"), true);

  const health = await h.relay.handle(new Request("https://relay.example/setup/health"));
  assert.equal(health.status, 200);
  assert.equal(health.headers.get("access-control-allow-origin"), null);
  const fromApp = await h.relay.handle(new Request("https://relay.example/setup/health", { headers: { origin: APP } }));
  assert.equal(fromApp.headers.get("access-control-allow-origin"), APP);
  const info = await fromApp.json();
  assert.deepEqual(Object.keys(info).slice(0, 8), ["ok", "chainId", "factory", "relayer", "balance", "agentGas", "practiceDollars", "limits"]);
  assert.equal(info.ok, true);
  assert.equal(info.chainId, 5042002);
  assert.equal(info.factory, getAddress(FACTORY));
  assert.equal(info.agentGas, "0.02");
  assert.equal(info.practiceDollars, "10000");
  assert.equal(info.limits.perIpPerHour, 5);
  assert.equal(info.limits.perOwnerPerDay, 3);
  assert.equal(info.limits.gasPerHour, "2");
  assert.equal(info.limits.gasPerDay, "20");
  assert.equal(info.limits.maxLeverage, 1000);
  assert.equal((await h.relay.handle(new Request("https://relay.example/other"))).status, 404);
  assert.equal((await h.relay.handle(new Request("https://relay.example/setup", { headers: { origin: APP } }))).status, 405);
});

// ───────────────────────────── The set-up ─────────────────────────────

test("a signed set-up is sent with AGENT_GAS for the key, then 10,000 practice dollars land in the account", async () => {
  const h = harness();
  const owner = throwaway("owner happy");
  const body = await signed(h, owner);
  const r = await call(h, body);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.ok, true);
  assert.equal(r.body.owner, owner.address);
  assert.equal(r.body.agentGas, "0.02");
  assert.match(r.body.txHash, /^0x[a]{63}1$/);
  const account = h.chain.state.accounts.get(owner.address.toLowerCase());
  assert.equal(r.body.account, account);
  assert.deepEqual(h.chain.calls.sendSetup.map((x) => x.value), [parseEther("0.02")]);
  assert.equal(h.chain.state.gas.get(body.agent.toLowerCase()), parseEther("0.02"));
  assert.deepEqual(r.body.practice, { minted: "10000", txHash: `0x${"b".repeat(63)}1` });
  assert.equal(h.chain.state.collateral.get(account.toLowerCase()), 10_000_000_000n);
  assert.equal(h.relay.stats.setups, 1);
});

test("v 0/1 signatures are accepted (converted to 27/28)", async () => {
  const h = harness();
  const r = await call(h, await signed(h, throwaway("owner v01"), { vZeroOne: true }));
  assert.equal(r.status, 200, JSON.stringify(r.body));
});

test("a signature from someone else, or for other settings, is refused before any gas is spent", async () => {
  const h = harness();
  const owner = throwaway("owner mismatch");
  const body = await signed(h, owner);
  const other = await call(h, { ...body, owner: throwaway("someone else").address });
  assert.equal(other.status, 401);
  assert.equal(other.body.code, "signature-mismatch");
  const changed = await call(h, { ...body, maxMargin: "99000000000" });
  assert.equal(changed.status, 401);
  assert.equal(changed.body.code, "signature-mismatch");
  const otherChain = await signed(h, owner);
  const h2 = harness({ CHAIN_ID: "31337" });
  assert.equal((await call(h2, otherChain)).body.code, "signature-mismatch");
  assert.equal(h.chain.calls.simulate, 0);
  assert.equal(h.chain.calls.sendSetup.length, 0);
});

test("simulation errors map to clear codes, and nothing is sent", async () => {
  const cases = [
    [Object.assign(new Error("reverted"), { data: { errorName: "SignatureExpired" } }), 400, "signature-expired"],
    [Object.assign(new Error("reverted"), { data: { errorName: "InvalidPolicy" } }), 400, "invalid-policy"],
    [Object.assign(new Error("reverted"), { cause: { data: { errorName: "ZeroAddress" } } }), 400, "invalid-policy"],
    [Object.assign(new Error("reverted"), { cause: { signature: "0x89d76d1f" } }), 400, "agent-refused-gas"],
    [Object.assign(new Error("Execution reverted"), { details: "insufficient funds for gas * price + value" }), 503, "relayer-empty"],
    [new Error("HTTP request failed. fetch failed"), 503, "rpc-unavailable"],
    [Object.assign(new Error("reverted"), { data: { errorName: "Panic" } }), 502, "simulation-failed"],
  ];
  for (const [error, status, code] of cases) {
    const h = harness();
    h.chain.simulateError = error;
    const r = await call(h, await signed(h, throwaway(`owner sim ${code}`)));
    assert.equal(r.status, status, `${code}: ${JSON.stringify(r.body)}`);
    assert.equal(r.body.code, code);
    assert.equal(h.chain.calls.sendSetup.length, 0, code);
  }
  // A real expiry, as the factory sees it.
  const h = harness();
  const late = await signed(h, throwaway("owner late"), { deadlineIn: 60 });
  h.advance(61_000);
  // Our own clock check catches it first.
  assert.equal((await call(h, late)).body.code, "deadline-passed");
});

// ───────────────────────────── Front-running and retries ─────────────────────────────

test("front-run: the nonce moved past the signed one and the key is approved, so the answer is success, with the key's gas topped up", async () => {
  const h = harness();
  const owner = throwaway("owner front-run");
  const body = await signed(h, owner);
  // Someone else relays it first (the fake chain applies it as the factory would).
  await h.chain.sendSetup({ ...body, expiry: BigInt(body.expiry), maxMargin: BigInt(body.maxMargin), deadline: BigInt(body.deadline) }, { value: 0n, gas: 0n });
  const before = h.chain.calls.sendSetup.length;
  const r = await call(h, body);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.alreadyDone, true);
  assert.equal(h.chain.calls.sendSetup.length, before, "the set-up is not sent again");
  // The front-runner sent no gas: the relay sends the key its AGENT_GAS, and the practice dollars.
  assert.deepEqual(h.chain.calls.sendGas.map((x) => [x.to, x.value]), [[body.agent, parseEther("0.02")]]);
  assert.equal(r.body.gas.sent, "0.02");
  assert.equal(r.body.practice.minted, "10000");
  // A retry of the same request: nothing more is sent (the key holds its gas, the dollars were minted once).
  const again = await call(h, body);
  assert.equal(again.status, 200);
  assert.equal(again.body.alreadyDone, true);
  assert.equal(again.body.gas, null);
  assert.equal(again.body.practice.skipped, "once-per-owner");
  assert.equal(h.chain.calls.sendGas.length, 1);
  assert.equal(h.chain.calls.mint.length, 1);
});

test("front-run: a used signature whose key is no longer approved is refused (409)", async () => {
  const h = harness();
  const owner = throwaway("owner used");
  const body = await signed(h, owner);
  assert.equal((await call(h, body)).status, 200);
  h.chain.state.policies.clear(); // the owner revoked the key since
  const r = await call(h, body);
  assert.equal(r.status, 409);
  assert.equal(r.body.code, "already-used");
  assert.equal(h.chain.calls.sendSetup.length, 1);
  // Changing anything in a used approval makes it a message this wallet never signed.
  const changed = await call(h, { ...body, deadline: String(h.now() + 60) });
  assert.equal(changed.status, 401);
  assert.equal(changed.body.code, "signature-mismatch");
});

test("a double submit is sent once, and InvalidSignature at simulation after the nonce moved counts as done", async () => {
  const h = harness();
  const owner = throwaway("owner double");
  const body = await signed(h, owner);
  const [a, b] = await Promise.all([call(h, body), call(h, body)]);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.equal(h.chain.calls.sendSetup.length, 1);

  // Same owner, two different keys signed at the same nonce: the second one is out of date once the first lands.
  const h2 = harness();
  const k1 = await signed(h2, owner);
  const k2 = await signed(h2, owner);
  const [r1, r2] = await Promise.all([call(h2, k1), call(h2, k2)]);
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 409, JSON.stringify(r2.body));
  assert.equal(h2.chain.calls.sendSetup.length, 1);
});

// ───────────────────────────── Practice dollars ─────────────────────────────

test("practice dollars: once per owner, skipped when the account already holds them, never on a live deployment", async () => {
  const h = harness();
  const owner = throwaway("owner mint");
  assert.equal((await call(h, await signed(h, owner))).body.practice.minted, "10000");
  // A second key for the same owner: no second mint.
  const second = await call(h, await signed(h, owner));
  assert.equal(second.status, 200);
  assert.equal(second.body.practice.skipped, "once-per-owner");
  assert.equal(h.chain.calls.mint.length, 1);

  // An account that already holds 10,000 gets nothing more.
  const h2 = harness();
  const rich = throwaway("owner rich");
  const account = `0x${keccak256(toHex(`account ${rich.address.toLowerCase()}`)).slice(26)}`;
  h2.chain.state.accounts.set(rich.address.toLowerCase(), account);
  h2.chain.state.collateral.set(account.toLowerCase(), 12_000_000_000n);
  const r = await call(h2, await signed(h2, rich));
  assert.equal(r.status, 200);
  assert.equal(r.body.practice.skipped, "has-funds");
  assert.equal(h2.chain.calls.mint.length, 0);

  // Live (non-test) collateral: no practice dollars and, by default, no gas for the key.
  const live = harness({ COLLATERAL: "usdc", PRACTICE_DOLLARS: "10000" });
  assert.equal(live.settings.practiceDollars, 0n);
  assert.equal(live.settings.agentGas, 0n);
  const lr = await call(live, await signed(live, throwaway("owner live")));
  assert.equal(lr.status, 200);
  assert.equal(lr.body.practice, null);
  assert.equal(lr.body.agentGas, "0");
  assert.equal(live.chain.calls.mint.length, 0);
  assert.deepEqual(live.chain.calls.sendSetup.map((x) => x.value), [0n]);
  // AGENT_GAS=0 is allowed on a test deployment too; 0.02 is the practice default.
  assert.equal(harness({ AGENT_GAS: "0" }).settings.agentGas, 0n);
  assert.equal(harness().settings.agentGas, parseEther("0.02"));
});

// ───────────────────────────── Rate limits and the gas budget ─────────────────────────────

test("per IP: 5 an hour, then 429 with Retry-After; TRUST_PROXY decides whose IP counts", async () => {
  const h = harness({ RELAY_PER_OWNER_DAY: "100" });
  for (let i = 0; i < 5; i += 1) {
    const r = await call(h, await signed(h, throwaway(`owner ip ${i}`)), { ip: "198.51.100.1" });
    assert.equal(r.status, 200, `request ${i}: ${JSON.stringify(r.body)}`);
  }
  const sixth = await call(h, await signed(h, throwaway("owner ip 6")), { ip: "198.51.100.1" });
  assert.equal(sixth.status, 429);
  assert.equal(sixth.body.code, "rate-ip");
  assert.ok(Number(sixth.headers.get("retry-after")) > 0 && Number(sixth.headers.get("retry-after")) <= 3_600);
  // Another IP is fine; after the hour the first one is too.
  assert.equal((await call(h, await signed(h, throwaway("owner ip 7")), { ip: "198.51.100.2" })).status, 200);
  h.advance(3_600_000);
  assert.equal((await call(h, await signed(h, throwaway("owner ip 8")), { ip: "198.51.100.1" })).status, 200);

  // On a plain HTTP host: the socket's peer, or with TRUST_PROXY the X-Forwarded-For entry that many hops from the
  // right; never CF-Connecting-IP, which only the Worker reads (Cloudflare sets it there).
  const headers = new Headers({ "cf-connecting-ip": "203.0.113.5", "x-forwarded-for": "10.0.0.1, 198.51.100.7" });
  assert.equal(clientIpOf(headers, "127.0.0.1", 0), "127.0.0.1");
  assert.equal(clientIpOf(headers, "127.0.0.1", 1), "198.51.100.7");
  assert.equal(clientIpOf(headers, "127.0.0.1", 2), "10.0.0.1");
  assert.equal(clientIpOf(headers, "127.0.0.1", 3), "127.0.0.1", "fewer hops than trusted proxies: the peer");
  assert.equal(clientIpOf(new Headers({ "cf-connecting-ip": "203.0.113.5" }), "127.0.0.1", 1), "127.0.0.1");
  assert.equal(clientIpOf(new Headers({ "x-forwarded-for": "10.0.0.1, 198.51.100.7" }), "::ffff:127.0.0.1", true), "198.51.100.7");
  assert.equal(clientIpOf({ "x-forwarded-for": "1.2.3.4" }, "::ffff:192.0.2.1", false), "192.0.2.1");
  assert.deepEqual(["1", "true", "2", "0", "", "no", "-1", "x"].map(trustedHops), [1, 1, 2, 0, 0, 0, 0, 0]);

  // IPv6 counts by /64: one subscriber cycling through its block shares one limit.
  assert.equal(ipKey("2001:db8:abcd:12:1::7"), "2001:db8:abcd:12::/64");
  assert.equal(ipKey("2001:0db8:abcd:0012:ffff:ffff:ffff:ffff"), "2001:db8:abcd:12::/64");
  assert.equal(ipKey("2001:db8::1"), "2001:db8:0:0::/64");
  assert.equal(ipKey("fe80::1%eth0"), "fe80:0:0:0::/64");
  assert.equal(ipKey("198.51.100.1"), "198.51.100.1");
  assert.equal(ipKey(""), "unknown");
  const v6 = harness();
  for (let i = 0; i < 5; i += 1) assert.equal((await call(v6, await signed(v6, throwaway(`owner v6 ${i}`)), { ip: `2001:db8:abcd:12::${i + 1}` })).status, 200);
  const rotated = await call(v6, await signed(v6, throwaway("owner v6 rotated")), { ip: "2001:db8:abcd:12:ffff::9" });
  assert.equal(rotated.status, 429, "another address in the same /64");
  assert.equal((await call(v6, await signed(v6, throwaway("owner v6 other")), { ip: "2001:db8:abcd:13::1" })).status, 200);
});

test("over HTTP: a spoofed leftmost X-Forwarded-For entry, rotated, or a CF-Connecting-IP sent by the client, does not escape the per-IP limit", async (t) => {
  const h = harness({ TRUST_PROXY: "1" });
  const server = createServer(nodeServe(h.relay.handle, { trustProxy: h.settings.trustProxy })).listen(0, "127.0.0.1");
  t.after(() => server.close());
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (body, headers) =>
    (await fetch(`${base}/setup`, { method: "POST", headers: { origin: APP, "content-type": "application/json", ...headers }, body: JSON.stringify(body) })).status;
  // The proxy in front appends the address it saw (198.51.100.40); the client makes up everything to its left.
  for (let i = 0; i < 5; i += 1) {
    assert.equal(await post(await signed(h, throwaway(`owner xff ${i}`)), { "x-forwarded-for": `10.1.${i}.1, 198.51.100.40`, "cf-connecting-ip": `10.2.${i}.1` }), 200, `request ${i + 1}`);
  }
  assert.equal(await post(await signed(h, throwaway("owner xff 6")), { "x-forwarded-for": "10.1.99.1, 198.51.100.40", "cf-connecting-ip": "10.2.99.1" }), 429);
  assert.equal(await post(await signed(h, throwaway("owner xff 7")), { "x-forwarded-for": "10.1.98.1, 10.1.97.1, 198.51.100.40" }), 429, "more spoofed entries");
  assert.equal(await post(await signed(h, throwaway("owner xff 8")), { "x-forwarded-for": "198.51.100.41" }), 200, "another client of the proxy");

  // Without TRUST_PROXY the headers do not count at all: the socket's peer (here 127.0.0.1) does.
  const plain = harness();
  const direct = createServer(nodeServe(plain.relay.handle, { trustProxy: plain.settings.trustProxy })).listen(0, "127.0.0.1");
  t.after(() => direct.close());
  await new Promise((r) => direct.once("listening", r));
  const directBase = `http://127.0.0.1:${direct.address().port}`;
  const send = async (body, headers) =>
    (await fetch(`${directBase}/setup`, { method: "POST", headers: { origin: APP, "content-type": "application/json", ...headers }, body: JSON.stringify(body) })).status;
  for (let i = 0; i < 5; i += 1) assert.equal(await send(await signed(plain, throwaway(`owner peer ${i}`)), { "x-forwarded-for": `203.0.113.${i}` }), 200);
  assert.equal(await send(await signed(plain, throwaway("owner peer 6")), { "x-forwarded-for": "203.0.113.77", "cf-connecting-ip": "203.0.113.78" }), 429);
});

test("per owner: 3 set-ups a day, then 429; refusals before sending do not count", async () => {
  const h = harness();
  const owner = throwaway("owner day");
  const mismatch = await call(h, { ...(await signed(h, owner)), maxMargin: "1" }, { ip: "192.0.2.50" });
  assert.equal(mismatch.status, 401);
  for (let i = 0; i < 3; i += 1) {
    const r = await call(h, await signed(h, owner), { ip: `192.0.2.${i}` });
    assert.equal(r.status, 200, `set-up ${i}: ${JSON.stringify(r.body)}`);
  }
  const fourth = await call(h, await signed(h, owner), { ip: "192.0.2.9" });
  assert.equal(fourth.status, 429);
  assert.equal(fourth.body.code, "rate-owner");
  assert.ok(Number(fourth.headers.get("retry-after")) > 3_600);
  assert.equal(h.chain.calls.sendSetup.length, 3);
});

test("the gas budget: per hour and per day, with Retry-After to the next window", async () => {
  // Each set-up: 2,000,000 gas at 40 gwei, plus 0.05 for the key and room for the mint: about 0.134.
  const h = harness({ AGENT_GAS: "0.05", RELAY_GAS_HOUR_USDC: "0.3", RELAY_GAS_DAY_USDC: "0.35", RELAY_PER_IP_HOUR: "100" });
  for (let i = 0; i < 2; i += 1) assert.equal((await call(h, await signed(h, throwaway(`owner budget ${i}`)))).status, 200);
  const third = await call(h, await signed(h, throwaway("owner budget 2")));
  assert.equal(third.status, 429);
  assert.equal(third.body.code, "budget-hour");
  assert.ok(Number(third.headers.get("retry-after")) <= 3_600);
  assert.equal(h.chain.calls.sendSetup.length, 2);
  const health = await (await h.relay.handle(new Request("https://relay.example/setup/health"))).json();
  assert.equal(health.ok, false);
  assert.equal(health.error, "budget-hour");
  h.advance(3_600_000);
  assert.equal((await call(h, await signed(h, throwaway("owner budget 3")))).status, 200);
  const day = await call(h, await signed(h, throwaway("owner budget 4")));
  assert.equal(day.status, 429);
  assert.equal(day.body.code, "budget-day");

  const b = gasBudget(10n, 15n, () => T0);
  assert.equal(b.room(10n).ok, true);
  b.spend(10n);
  assert.deepEqual(b.room(1n), { ok: false, code: "budget-hour", retryAfter: 3_600 });
});

test("an empty relayer reports itself unhealthy, and limiters count per key in fixed windows", async () => {
  const h = harness();
  h.chain.state.relayer = parseEther("0.01");
  const health = await (await h.relay.handle(new Request("https://relay.example/setup/health"))).json();
  assert.equal(health.ok, false);
  assert.equal(health.error, "relayer-empty");
  assert.equal(health.balance, "0.01");

  let t = 0;
  const l = windowLimiter(2, 1_000, () => t);
  assert.equal((await l.take("a")).ok, true);
  assert.equal((await l.take("a")).ok, true);
  assert.deepEqual(await l.take("a"), { ok: false, retryAfter: 1 });
  assert.equal((await l.peek("b")).ok, true);
  t = 1_000;
  assert.equal((await l.take("a")).ok, true);
});

test("routing: the keeper hands only the relay's paths to it", () => {
  for (const p of ["/setup", "/setup/", "/setup/health", "/setup?x=1", "/relay/setup/health"]) assert.equal(isRelayPath(p), true, p);
  for (const p of ["/health", "/setupx", "/", "/setup/other"]) assert.equal(isRelayPath(p), false, p);
});
