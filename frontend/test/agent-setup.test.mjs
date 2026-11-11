// The one-signature set-up message (src/lib/agent-setup.ts) against the vectors generated from the contract:
// contracts/test/fixtures/agent-setup-vectors.json, which contracts/test/AgentSetupVector.t.sol checks against
// AgentAccountFactory.setupHash / setupMessage and whose signatures the factory accepts. The SDK's copy of the
// helper is tested against the same file.
// Run from frontend/ with: node --test test/agent-setup.test.mjs   (Node 22.18+ strips the TypeScript types on import)
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { hashMessage, recoverMessageAddress, toHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { AGENT_SETUP_TEXT, AGENT_SETUP_TYPEHASH, agentSetupHash, agentSetupMessage } from "../src/lib/agent-setup.ts";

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

test("the type hash and the text are the factory's", () => {
  assert.equal(AGENT_SETUP_TYPEHASH, fixture.typehash);
  assert.equal(AGENT_SETUP_TEXT, fixture.text);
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
    assert.match(message, /^Dry Powder\nLet a trading key on this device trade for you\. It can never withdraw\.\n\nApproval 0x[0-9a-f]{64}$/);
  });

  test(`${v.name}: personal_sign of the message gives the signature the factory accepted`, async () => {
    const owner = privateKeyToAccount(v.ownerKey);
    assert.equal(owner.address, v.owner);
    const message = agentSetupMessage(paramsOf(v));
    assert.equal(await owner.signMessage({ message }), v.signature);
    assert.equal(await recoverMessageAddress({ message, signature: v.signature }), v.owner);
  });
}

test("values the contract cannot take are refused", () => {
  const p = paramsOf(fixture.vectors[0]);
  assert.throws(() => agentSetupHash({ ...p, maxLeverage: 65_536 }), RangeError);
  assert.throws(() => agentSetupHash({ ...p, expiry: 2n ** 64n }), RangeError);
  assert.throws(() => agentSetupHash({ ...p, maxMargin: -1n }), RangeError);
  assert.throws(() => agentSetupHash({ ...p, deadline: 1.5 }), RangeError);
});
