import assert from "node:assert/strict";
import { test } from "node:test";
import { openStream } from "../src/stream.mjs";
import { startWsServer, waitFor } from "./helpers/ws-server.mjs";

test("subscribes on connect and hands over parsed messages", async () => {
  const server = await startWsServer({
    onConnection: (c) => {
      c.onMessage = (m) => {
        if (m.subscribe) c.send({ hello: m.subscribe });
      };
    },
  });
  const got = [];
  const s = openStream({ name: "t", url: server.url, onOpen: (send) => send({ subscribe: "BTC" }), onMessage: (m) => got.push(m) });
  try {
    await waitFor(() => got.length > 0, 3_000, "first message");
    assert.deepEqual(got[0], { hello: "BTC" });
    assert.equal(s.healthy(), true);
    assert.equal(s.status().state, "open");
  } finally {
    s.close();
    await server.close();
  }
});

test("reconnects after the venue drops the connection, and subscribes again", async () => {
  let connections = 0;
  const server = await startWsServer({
    onConnection: (c) => {
      connections += 1;
      c.onMessage = () => {
        // The first connection dies right after subscribing; the next one stays.
        if (connections === 1) c.terminate();
        else c.send({ ok: true });
      };
    },
  });
  const got = [];
  const s = openStream({ name: "t", url: server.url, minBackoffMs: 20, onOpen: (send) => send({ subscribe: true }), onMessage: (m) => got.push(m) });
  try {
    await waitFor(() => got.length > 0, 3_000, "message after the reconnect");
    assert.equal(connections, 2);
    assert.ok(s.status().reconnects >= 1);
    for (const c of server.clients) assert.deepEqual(c.received[0], { subscribe: true }, "subscribed again on the new connection");
  } finally {
    s.close();
    await server.close();
  }
});

test("backs off exponentially while the venue refuses, then recovers", async () => {
  const attempts = [];
  let refusing = true;
  const server = await startWsServer({
    refuse: () => {
      attempts.push(Date.now());
      return refusing;
    },
    onConnection: (c) => c.send({ up: true }),
  });
  const got = [];
  const s = openStream({ name: "t", url: server.url, minBackoffMs: 40, maxBackoffMs: 2_000, onMessage: (m) => got.push(m) });
  try {
    await waitFor(() => attempts.length >= 5, 5_000, "five refused attempts");
    const gaps = attempts.slice(1, 5).map((t, i) => t - attempts[i]);
    // Attempt k waits 40 ms * 2^k, jittered to between half and all of it.
    gaps.forEach((g, k) => assert.ok(g >= 40 * 2 ** k * 0.5 - 5, `gap ${k} (${g} ms) at least half of ${40 * 2 ** k} ms`));
    assert.ok(gaps[3] > gaps[0], `the wait grows (${gaps.join(", ")} ms)`);
    refusing = false;
    await waitFor(() => got.length > 0, 5_000, "connection once the venue accepts");
    assert.equal(s.healthy(), true);
  } finally {
    s.close();
    await server.close();
  }
});

test("a silent socket is treated as dead and replaced", async () => {
  let connections = 0;
  // Accepts, then never says a word: a half-open connection looks exactly like this from the client.
  const server = await startWsServer({ onConnection: () => (connections += 1) });
  const s = openStream({ name: "t", url: server.url, staleMs: 150, minBackoffMs: 10 });
  try {
    await waitFor(() => connections >= 2, 3_000, "a second connection");
    assert.match(String(s.status().lastError), /silent for \d+ ms/);
  } finally {
    s.close();
    await server.close();
  }
});

test("application pings keep a quiet stream healthy", async () => {
  let connections = 0;
  const server = await startWsServer({
    onConnection: (c) => {
      connections += 1;
      c.onMessage = (m) => {
        if (m.ping) c.send({ pong: true });
      };
    },
  });
  const s = openStream({ name: "t", url: server.url, staleMs: 200, ping: () => ({ ping: true }), pingMs: 50 });
  try {
    await waitFor(() => s.healthy(), 3_000, "open");
    await new Promise((r) => setTimeout(r, 700));
    assert.equal(connections, 1, "never replaced");
    assert.equal(s.healthy(), true);
    assert.ok(s.status().messages >= 5);
  } finally {
    s.close();
    await server.close();
  }
});

test("close() stops for good", async () => {
  let connections = 0;
  const server = await startWsServer({ onConnection: () => (connections += 1) });
  const s = openStream({ name: "t", url: server.url, minBackoffMs: 10 });
  try {
    await waitFor(() => connections === 1, 3_000, "connected");
    s.close();
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(connections, 1);
    assert.equal(s.status().state, "stopped");
    assert.equal(s.healthy(), false);
  } finally {
    await server.close();
  }
});
