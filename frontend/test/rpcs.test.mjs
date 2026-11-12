// Which RPCs the app reads from, and in what order (src/lib/rpcs.ts), and how a rate-limited RPC is recognised.
// Run from frontend/ with: node --test test/rpcs.test.mjs   (Node 22.18+ strips the TypeScript types on import)
import assert from "node:assert/strict";
import test from "node:test";
import { isRateLimited, readRpcs } from "../src/lib/rpcs.ts";

test("on Arc Testnet the app reads from dRPC and Blockdaemon first and leaves Arc's endpoint to the wallet", () => {
  const urls = readRpcs("https://rpc.testnet.arc.io", 5042002);
  assert.deepEqual(urls, ["https://rpc.drpc.testnet.arc.io", "https://rpc.blockdaemon.testnet.arc.io", "https://rpc.testnet.arc.io", "https://rpc.quicknode.testnet.arc.io"]);
});

test("a private RPC goes first, with Arc's public ones behind it; other chains keep only their own", () => {
  assert.deepEqual(readRpcs("https://arc-testnet.example.com/key", 5042002).slice(0, 2), ["https://arc-testnet.example.com/key", "https://rpc.drpc.testnet.arc.io"]);
  assert.deepEqual(readRpcs("http://127.0.0.1:8545", 31337), ["http://127.0.0.1:8545"]);
  assert.deepEqual(readRpcs("https://rpc.mainnet.arc.io", 5042), ["https://rpc.mainnet.arc.io"]);
});

test("rate limiting is recognised however it arrives", () => {
  // Arc's endpoint, straight.
  assert.equal(isRateLimited({ code: -32005, message: "rate limit exceeded" }), true);
  // MetaMask: -32603 with the endpoint's answer under data (what viem then reports as a revert without a reason).
  assert.equal(isRateLimited({ code: -32603, message: "Internal JSON-RPC error.", data: { code: -32005, message: "rate limit exceeded" } }), true);
  // Deep in a viem cause chain, and as HTTP 429.
  assert.equal(isRateLimited({ shortMessage: "The contract function reverted.", cause: { cause: { details: "Too Many Requests" } } }), true);
  assert.equal(isRateLimited({ name: "HttpRequestError", status: 429 }), true);
});

test("an ordinary revert or a rejected request is not rate limiting", () => {
  assert.equal(isRateLimited({ code: 3, message: "execution reverted", data: "0x08c379a0" }), false);
  assert.equal(isRateLimited({ code: 4001, message: "User rejected the request." }), false);
  assert.equal(isRateLimited(new Error("insufficient funds for gas")), false);
  assert.equal(isRateLimited(null), false);
});
