#!/usr/bin/env node
// Plain Node entry for the one-signature set-up relay: the keeper's handler (keeper/src/setup-relay.mjs) on node:http,
// no framework (Node 22+; `npm ci` in keeper/ for viem). See README.md and docs/sign-to-trade.md.
//
//   RPC_URL=https://rpc.testnet.arc.io RELAYER_KEY=0x… DEPLOYMENT=../../deployments/arc-testnet.json node server.mjs
//
// Serve it over TLS (a reverse proxy or a tunnel): the app is https and may only call https. Behind proxies that
// append to X-Forwarded-For set TRUST_PROXY to how many there are (1 for one), so the per-IP limit takes the entry that
// many from the right; without it, the socket's peer. CF-Connecting-IP is never read here (a client can send it).
import { readFileSync } from "node:fs";
import http from "node:http";
import { pathToFileURL } from "node:url";
import { nodeServe, relayFromEnv } from "../../keeper/src/setup-relay.mjs";

/** Starts the relay. `deps` as relayFromEnv takes them (tests pass a fake chain). The server carries `.relay`. */
export function startServer({ env = process.env, port = Number(env.PORT ?? 8790), host = env.HOST ?? "127.0.0.1", deps = {} } = {}) {
  const deployment = env.DEPLOYMENT ? JSON.parse(readFileSync(env.DEPLOYMENT, "utf8")) : {};
  const relay = relayFromEnv(env, { deployment, ...deps });
  const server = http.createServer(nodeServe(relay.handle, { trustProxy: relay.settings.trustProxy }));
  server.relay = relay;
  server.listen(port, host);
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = startServer();
  server.on("listening", async () => {
    const { address, port } = server.address();
    const health = await server.relay.health().catch(() => null);
    console.log(
      `[setup-relay] listening on http://${address}:${port}: relayer ${health?.relayer ?? "?"} (balance ${health?.balance ?? "?"}), factory ${server.relay.settings.factory}, ` +
        `origins ${[...server.relay.settings.origins].join(", ") || "none (set ALLOWED_ORIGINS or APP_URL)"}${server.relay.settings.dev ? " + localhost (DEV)" : ""}`,
    );
  });
}
