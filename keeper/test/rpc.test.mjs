// Hedged reads over several RPC endpoints (src/rpc.mjs).
import assert from "node:assert/strict";
import test from "node:test";
import { hedgedRequest, isFinalRpcError } from "../src/rpc.mjs";

const after = (ms, fn) => new Promise((resolve, reject) => setTimeout(() => Promise.resolve().then(fn).then(resolve, reject), ms));
const endpoint = (name, ms, outcome, calls) => (args) => {
  calls.push(`${name}:${args.method}`);
  return after(ms, () => {
    if (outcome instanceof Error) throw outcome;
    return `${name}:${outcome}`;
  });
};
const rpcError = (details, code = -32005) => Object.assign(new Error(details), { details, code });

test("a fast endpoint answers alone", async () => {
  const calls = [];
  const request = hedgedRequest([endpoint("a", 5, "ok", calls), endpoint("b", 5, "ok", calls)], { hedgeMs: 100 });
  assert.equal(await request({ method: "eth_blockNumber" }), "a:ok");
  await after(150, () => {});
  assert.deepEqual(calls, ["a:eth_blockNumber"]);
});

test("a slow endpoint costs the hedge, not its whole wait, and the faster one leads next time", async () => {
  const calls = [];
  const request = hedgedRequest([endpoint("slow", 2_000, "late", calls), endpoint("fast", 10, "ok", calls)], { hedgeMs: 50 });
  const t0 = Date.now();
  assert.equal(await request({ method: "eth_getLogs" }), "fast:ok");
  assert.ok(Date.now() - t0 < 500, `took ${Date.now() - t0} ms`);
  assert.equal(request.lead(), 1);
  calls.length = 0;
  assert.equal(await request({ method: "eth_getLogs" }), "fast:ok");
  assert.deepEqual(calls, ["fast:eth_getLogs"]);
});

test("a rate-limited endpoint hands over at once, without waiting for the hedge", async () => {
  const calls = [];
  const request = hedgedRequest([endpoint("limited", 1, rpcError("rate limit exceeded"), calls), endpoint("b", 5, "ok", calls)], { hedgeMs: 10_000 });
  const t0 = Date.now();
  assert.equal(await request({ method: "eth_call" }), "b:ok");
  assert.ok(Date.now() - t0 < 500);
});

test("a revert is the answer: no other endpoint is asked", async () => {
  const calls = [];
  const revert = rpcError("execution reverted: InvalidTrigger()", 3);
  const request = hedgedRequest([endpoint("a", 5, revert, calls), endpoint("b", 5, "ok", calls)], { hedgeMs: 1_000 });
  await assert.rejects(request({ method: "eth_call" }), /execution reverted/);
  assert.deepEqual(calls, ["a:eth_call"]);
});

test("when every endpoint fails, the first error comes back", async () => {
  const calls = [];
  const request = hedgedRequest([endpoint("a", 5, rpcError("rate limit exceeded"), calls), endpoint("b", 5, rpcError("bad gateway", -32603), calls)]);
  await assert.rejects(request({ method: "eth_call" }), /rate limit exceeded/);
  assert.equal(calls.length, 2);
});

test("sends go to one endpoint at a time and stop at an answer the network would repeat", async () => {
  const calls = [];
  const send = hedgedRequest([endpoint("a", 5, rpcError("too many requests", 429), calls), endpoint("b", 5, "0xhash", calls), endpoint("c", 5, "0xother", calls)]);
  assert.equal(await send({ method: "eth_sendRawTransaction" }), "b:0xhash");
  assert.deepEqual(calls, ["a:eth_sendRawTransaction", "b:eth_sendRawTransaction"]);
  const seen = [];
  const known = hedgedRequest([endpoint("a", 5, rpcError("nonce too low", -32000), seen), endpoint("b", 5, "0xhash", seen)]);
  await assert.rejects(known({ method: "eth_sendRawTransaction" }), /nonce too low/);
  assert.deepEqual(seen, ["a:eth_sendRawTransaction"]);
});

test("one endpoint is used as it is; final errors are told apart from transport trouble", async () => {
  const calls = [];
  const request = hedgedRequest([endpoint("only", 1, "ok", calls)]);
  assert.equal(await request({ method: "eth_chainId" }), "only:ok");
  assert.equal(isFinalRpcError(rpcError("execution reverted", -32000)), true);
  assert.equal(isFinalRpcError(rpcError("rate limit exceeded: execution reverted later?", -32005)), false);
  assert.equal(isFinalRpcError(Object.assign(new Error("The request took too long to respond."), { name: "TimeoutError" })), false);
  assert.equal(isFinalRpcError({ code: 3 }), true);
});
