// The Node entry's client IP (server.mjs clientIpOf): the rate limit's key behind a proxy.
// Run from ops/onramp-session with: node --test test/
import assert from "node:assert/strict";
import test from "node:test";
import { clientIpOf } from "../server.mjs";

const req = (xff, remoteAddress = "10.0.0.2") => ({ headers: xff === undefined ? {} : { "x-forwarded-for": xff }, socket: { remoteAddress } });

test("with no trusted proxy, X-Forwarded-For is ignored and the socket's peer counts", () => {
  assert.equal(clientIpOf(req("1.2.3.4"), 0), "10.0.0.2");
  assert.equal(clientIpOf(req(undefined, "::ffff:203.0.113.9"), 0), "203.0.113.9");
});

test("behind one proxy the rightmost entry counts, so a spoofed leftmost entry changes nothing", () => {
  // The proxy appends the address it saw: whatever the client sent sits to the left of it.
  const seen = new Set(["9.9.9.1", "9.9.9.2", "9.9.9.3"].map((spoof) => clientIpOf(req(`${spoof}, 198.51.100.7`), 1)));
  assert.deepEqual([...seen], ["198.51.100.7"]);
  assert.equal(clientIpOf(req("198.51.100.7"), 1), "198.51.100.7");
});

test("behind two proxies the second entry from the right counts", () => {
  assert.equal(clientIpOf(req("6.6.6.6, 198.51.100.7, 10.1.1.1"), 2), "198.51.100.7");
});

test("a header shorter than the trusted hops falls back to the socket's peer", () => {
  assert.equal(clientIpOf(req("198.51.100.7"), 2), "10.0.0.2");
  assert.equal(clientIpOf(req(""), 1), "10.0.0.2");
});
