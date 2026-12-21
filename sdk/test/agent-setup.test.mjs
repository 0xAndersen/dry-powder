// The one-signature set-up message (src/agent-setup.ts) against the vectors generated from the contract:
// contracts/test/fixtures/agent-setup-vectors.json, which contracts/test/AgentSetupVector.t.sol checks against
// AgentAccountFactory.setupHash / setupMessage and whose signatures the factory accepts. The app's copy of the
// helper (frontend/src/lib/agent-setup.ts) is tested against the same file.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { hashMessage, recoverMessageAddress, toHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { AGENT_SETUP_TEXT, AGENT_SETUP_TYPE, AGENT_SETUP_TYPEHASH, agentSetupHash, agentSetupMessage } from "../dist/index.js";

const fixture = JSON.parse(readFileSync(new URL("../../contracts/test/fixtures/agent-setup-vectors.json", import.meta.url), "utf8"));

const paramsOf = (v) => ({
  chainId: v.chainId,
  factory: v.factory,
  owner: v.owner,
  agent: v.agent,
  expiry: BigInt(v.expiry),
  maxLeverage: v.maxLeverage,
  maxMargin: BigInt(v.maxMargin),
  perDay: BigInt(v.perDay),
  nonce: BigInt(v.nonce),
  deadline: BigInt(v.deadline),
});

/** The layout AgentAccountFactory.setupMessage documents: the text, the key, the policy, a blank line, the hash. */
const LAYOUT =
  /^Dry Powder\nLet this trading key trade for you\. It can never withdraw\.\n\nNetwork: (Arc mainnet \(chain 5042\), Live: real USDC|Arc Testnet \(chain 5042002\), Practice: test money|a local test chain \(chain 31337\), Practice: test money|chain [0-9]+)\nFactory: 0x[0-9a-f]{40}\nKey: 0x[0-9a-f]{40}\nUp to [1-9][0-9]*x and (0|[1-9][0-9]*)(\.[0-9]{0,5}[1-9])? USDC an order\nDaily budget: (0|[1-9][0-9]*)(\.[0-9]{0,5}[1-9])? USDC\nUntil [1-9][0-9]{3,}-[01][0-9]-[0-3][0-9] [0-2][0-9]:[0-5][0-9] UTC\nSignature valid until [0-9]{4,}-[01][0-9]-[0-3][0-9] [0-2][0-9]:[0-5][0-9] UTC\n\nApproval 0x[0-9a-f]{64}$/;

test("the type string, its hash and the text are the factory's", () => {
  assert.equal(AGENT_SETUP_TYPEHASH, fixture.typehash);
  assert.equal(AGENT_SETUP_TEXT, fixture.text);
  assert.match(AGENT_SETUP_TYPE, /^DryPowderAgentSetup\(uint256 chainId,address factory,address owner,address agent,uint64 expiry,uint16 maxLeverage,uint128 maxMargin,uint128 perDay,uint256 nonce,uint256 deadline\)$/);
  assert.equal(fixture.vectors.length, 5);
  assert.equal(fixture.messages.length, 24);
});

for (const v of fixture.vectors) {
  test(`${v.name}: the hash and the message are the factory's bytes`, () => {
    const p = paramsOf(v);
    assert.equal(agentSetupHash(p), v.hash);
    const message = agentSetupMessage(p);
    assert.equal(message, v.message);
    assert.equal(toHex(message), v.messageHex);
    assert.equal(hashMessage(message), v.digest);
    assert.match(message, LAYOUT);
    assert.ok(message.startsWith(`${AGENT_SETUP_TEXT}Network: Arc Testnet (chain 5042002), Practice: test money\nFactory: ${v.factory.toLowerCase()}\nKey: ${v.agent.toLowerCase()}\nUp to ${v.maxLeverage}x and `));
    assert.ok(message.endsWith(`\n\nApproval ${v.hash}`));
  });

  test(`${v.name}: personal_sign of the message gives the signature the factory accepted`, async () => {
    const owner = privateKeyToAccount(v.ownerKey);
    assert.equal(owner.address, v.owner);
    const message = agentSetupMessage(paramsOf(v));
    assert.equal(await owner.signMessage({ message }), v.signature);
    assert.equal(await recoverMessageAddress({ message, signature: v.signature }), v.owner);
  });
}

test("the factory's messages for pseudo-random keys and policies, byte for byte", () => {
  for (const [i, m] of fixture.messages.entries()) {
    const message = agentSetupMessage(paramsOf(m));
    assert.equal(message, m.message, `messages[${i}]`);
    assert.match(message, LAYOUT, `messages[${i}]`);
  }
});

test("margins, times and keys read as the factory writes them", () => {
  const p = paramsOf(fixture.vectors[0]);
  const lines = (change) => agentSetupMessage({ ...p, ...change }).split("\n");
  const margin = (maxMargin) => lines({ maxMargin })[6];
  assert.equal(margin(1_000_000_000n), "Up to 50x and 1000 USDC an order");
  assert.equal(margin(1_500_000n), "Up to 50x and 1.5 USDC an order");
  assert.equal(margin(1n), "Up to 50x and 0.000001 USDC an order");
  assert.equal(margin(100_000n), "Up to 50x and 0.1 USDC an order");
  assert.equal(margin(1_010_000n), "Up to 50x and 1.01 USDC an order");
  assert.equal(margin(2n ** 128n - 1n), "Up to 50x and 340282366920938463463374607431768.211455 USDC an order");
  const until = (expiry) => lines({ expiry })[8];
  assert.equal(until(0n), "Until 1970-01-01 00:00 UTC");
  assert.equal(until(59), "Until 1970-01-01 00:00 UTC");
  assert.equal(until(951_782_400n), "Until 2000-02-29 00:00 UTC");
  assert.equal(until(951_868_800n), "Until 2000-03-01 00:00 UTC");
  assert.equal(until(4_107_542_400n), "Until 2100-03-01 00:00 UTC");
  assert.equal(until(1_794_441_599n), "Until 2026-11-11 23:59 UTC");
  assert.equal(until(1_794_441_600n), "Until 2026-11-12 00:00 UTC");
  assert.equal(until(253_402_300_799n), "Until 9999-12-31 23:59 UTC");
  assert.equal(until(253_402_300_800n), "Until 10000-01-01 00:00 UTC");
  assert.equal(until(2n ** 64n - 1n), "Until 584554051223-11-09 07:00 UTC");
  assert.equal(lines({ maxLeverage: 65_535 })[6], "Up to 65535x and 500 USDC an order");
  assert.equal(lines({ agent: "0x0000000000000000000000000000000000C0FFEE" })[5], "Key: 0x0000000000000000000000000000000000c0ffee");
});

test("any time reads as JavaScript's date of that minute, any margin as its digits with the point six from the end", () => {
  const p = paramsOf(fixture.vectors[0]);
  let seed = 0x5eed; // mulberry32: the same draws on every run
  const next = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (t ^ (t >>> 14)) >>> 0;
  };
  const random = (bits) => {
    let r = 0n;
    for (let i = 0; i < bits; i += 32) r = (r << 32n) | BigInt(next());
    return r >> BigInt(Math.ceil(bits / 32) * 32 - (1 + (next() % bits))); // 1 to `bits` bits
  };
  const two = (n) => String(n).padStart(2, "0");
  for (let i = 0; i < 500; i++) {
    const expiry = random(43) % 8_640_000_000_001n; // up to JavaScript's last date, in 275760
    const d = new Date(Number(expiry) * 1000);
    const date = `${String(d.getUTCFullYear()).padStart(4, "0")}-${two(d.getUTCMonth() + 1)}-${two(d.getUTCDate())} ${two(d.getUTCHours())}:${two(d.getUTCMinutes())}`;
    const maxMargin = random(128);
    const digits = maxMargin.toString().padStart(7, "0");
    const decimals = digits.slice(-6).replace(/0+$/, "");
    const usdc = decimals ? `${digits.slice(0, -6)}.${decimals}` : digits.slice(0, -6);
    const lines = agentSetupMessage({ ...p, expiry, maxMargin }).split("\n");
    assert.equal(lines[8], `Until ${date} UTC`, `expiry ${expiry}`);
    assert.equal(lines[6], `Up to 50x and ${usdc} USDC an order`, `maxMargin ${maxMargin}`);
  }
});

test("numbers and bigints give the same hash and message; addresses in any case", () => {
  const v = fixture.vectors[0];
  const p = paramsOf(v);
  const asNumbers = { ...p, chainId: BigInt(v.chainId), expiry: Number(v.expiry), maxLeverage: BigInt(v.maxLeverage), nonce: 0, deadline: Number(v.deadline) };
  assert.equal(agentSetupHash(asNumbers), v.hash);
  assert.equal(agentSetupMessage(asNumbers), v.message);
  const lowercase = { ...p, factory: v.factory.toLowerCase(), owner: v.owner.toLowerCase(), agent: v.agent.toLowerCase() };
  assert.equal(agentSetupHash(lowercase), v.hash);
  assert.equal(agentSetupMessage(lowercase), v.message);
});

test("every parameter is in the hash", () => {
  const p = paramsOf(fixture.vectors[0]);
  const other = "0x000000000000000000000000000000000000dEaD";
  const changed = [
    { chainId: 1 },
    { factory: other },
    { owner: other },
    { agent: other },
    { expiry: p.expiry + 1n },
    { maxLeverage: p.maxLeverage + 1 },
    { maxMargin: p.maxMargin + 1n },
    { perDay: p.perDay + 1n },
    { nonce: p.nonce + 1n },
    { deadline: p.deadline + 1n },
  ];
  const hashes = new Set(changed.map((c) => agentSetupHash({ ...p, ...c })));
  assert.equal(hashes.size, changed.length);
  assert.ok(!hashes.has(fixture.vectors[0].hash));
});

test("another chain, factory, key, cap, or minute of expiry or deadline changes the text the wallet shows, not only the hash", () => {
  const p = paramsOf(fixture.vectors[0]);
  const other = "0x000000000000000000000000000000000000dEaD";
  const shown = (change) => agentSetupMessage({ ...p, ...change }).split("\n\nApproval ")[0];
  const text = shown({});
  for (const change of [{ chainId: 1 }, { factory: other }, { agent: other }, { maxLeverage: p.maxLeverage + 1 }, { maxMargin: p.maxMargin + 1n }, { perDay: p.perDay + 1n }, { expiry: p.expiry + 60n }, { deadline: p.deadline + 60n }]) {
    assert.notEqual(shown(change), text, JSON.stringify(change, (_, x) => (typeof x === "bigint" ? `${x}` : x)));
  }
  // The rest is in the hash only: the owner (who signs), the nonce, the seconds.
  for (const change of [{ owner: other }, { nonce: p.nonce + 1n }, { deadline: p.deadline + 1n }, { expiry: p.expiry + 1n }]) {
    assert.equal(shown(change), text);
  }
});

test("values the contract cannot take are refused, whatever viem version encodes them", () => {
  const p = paramsOf(fixture.vectors[0]);
  for (const bad of [
    { maxLeverage: 65_536 },
    { maxLeverage: 2.5 },
    { expiry: 2n ** 64n },
    { maxMargin: 2n ** 128n },
    { maxMargin: -1n },
    { perDay: 0n },
    { perDay: 2n ** 128n },
    { nonce: 2 ** 53 },
  ]) {
    assert.throws(() => agentSetupHash({ ...p, ...bad }), RangeError);
    assert.throws(() => agentSetupMessage({ ...p, ...bad }), RangeError);
  }
  assert.throws(() => agentSetupHash({ ...p, owner: "0x1234" }));
  assert.throws(() => agentSetupMessage({ ...p, agent: "0x1234" }));
});

test("the message names the network and the factory, and when the signature stops working", () => {
  const p = paramsOf(fixture.vectors[0]);
  const lines = (change) => agentSetupMessage({ ...p, ...change }).split("\n");
  assert.equal(lines({ chainId: 5042 })[3], "Network: Arc mainnet (chain 5042), Live: real USDC");
  assert.equal(lines({ chainId: 5042002 })[3], "Network: Arc Testnet (chain 5042002), Practice: test money");
  assert.equal(lines({ chainId: 31337 })[3], "Network: a local test chain (chain 31337), Practice: test money");
  assert.equal(lines({ chainId: 1 })[3], "Network: chain 1");
  assert.equal(lines({})[4], `Factory: ${p.factory.toLowerCase()}`);
  assert.equal(lines({ deadline: 1_794_441_599n })[9], "Signature valid until 2026-11-11 23:59 UTC");
  assert.equal(lines({ perDay: 2_500_500_000n })[7], "Daily budget: 2500.5 USDC");
});
