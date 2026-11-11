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
  nonce: BigInt(v.nonce),
  deadline: BigInt(v.deadline),
});

test("the type string, its hash and the text are the factory's", () => {
  assert.equal(AGENT_SETUP_TYPEHASH, fixture.typehash);
  assert.equal(AGENT_SETUP_TEXT, fixture.text);
  assert.match(AGENT_SETUP_TYPE, /^DryPowderAgentSetup\(uint256 chainId,address factory,address owner,address agent,uint64 expiry,uint16 maxLeverage,uint128 maxMargin,uint256 nonce,uint256 deadline\)$/);
  assert.equal(fixture.vectors.length, 2);
});

for (const v of fixture.vectors) {
  test(`${v.name}: the hash and the message are the factory's bytes`, () => {
    const p = paramsOf(v);
    assert.equal(agentSetupHash(p), v.hash);
    const message = agentSetupMessage(p);
    assert.equal(message, v.message);
    assert.equal(toHex(message), v.messageHex);
    assert.equal(hashMessage(message), v.digest);
    assert.match(message, /\nApproval 0x[0-9a-f]{64}$/);
  });

  test(`${v.name}: personal_sign of the message gives the signature the factory accepted`, async () => {
    const owner = privateKeyToAccount(v.ownerKey);
    assert.equal(owner.address, v.owner);
    const message = agentSetupMessage(paramsOf(v));
    assert.equal(await owner.signMessage({ message }), v.signature);
    assert.equal(await recoverMessageAddress({ message, signature: v.signature }), v.owner);
  });
}

test("numbers and bigints give the same hash; addresses in any case", () => {
  const v = fixture.vectors[0];
  const p = paramsOf(v);
  const asNumbers = { ...p, chainId: BigInt(v.chainId), expiry: Number(v.expiry), maxLeverage: BigInt(v.maxLeverage), nonce: 0, deadline: Number(v.deadline) };
  assert.equal(agentSetupHash(asNumbers), v.hash);
  assert.equal(agentSetupHash({ ...p, factory: v.factory.toLowerCase(), owner: v.owner.toLowerCase(), agent: v.agent.toLowerCase() }), v.hash);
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
    { nonce: p.nonce + 1n },
    { deadline: p.deadline + 1n },
  ];
  const hashes = new Set(changed.map((c) => agentSetupHash({ ...p, ...c })));
  assert.equal(hashes.size, changed.length);
  assert.ok(!hashes.has(fixture.vectors[0].hash));
});

test("values the contract cannot take are refused, whatever viem version encodes them", () => {
  const p = paramsOf(fixture.vectors[0]);
  assert.throws(() => agentSetupHash({ ...p, maxLeverage: 65_536 }), RangeError);
  assert.throws(() => agentSetupHash({ ...p, maxLeverage: 2.5 }), RangeError);
  assert.throws(() => agentSetupHash({ ...p, expiry: 2n ** 64n }), RangeError);
  assert.throws(() => agentSetupHash({ ...p, maxMargin: 2n ** 128n }), RangeError);
  assert.throws(() => agentSetupHash({ ...p, maxMargin: -1n }), RangeError);
  assert.throws(() => agentSetupHash({ ...p, nonce: 2 ** 53 }), RangeError);
  assert.throws(() => agentSetupHash({ ...p, owner: "0x1234" }));
});
