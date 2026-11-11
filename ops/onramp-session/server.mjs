#!/usr/bin/env node
// Plain Node entry for the card-payment session server (handler.mjs), no framework and no dependencies (Node 20+).
// Use it on a host with a fixed outbound IP when the provider whitelists IPs (Transak does).
//
//   ONRAMP_PROVIDER=transak TRANSAK_API_KEY=… TRANSAK_API_SECRET=… ALLOWED_ORIGINS=https://you.github.io node server.mjs
//
// Serve it over TLS (a reverse proxy or a tunnel): the app is https and may only call https. Behind a proxy set
// TRUST_PROXY=1 so the rate limit and the provider see the buyer's IP, not the proxy's.
import http from "node:http";
import { pathToFileURL } from "node:url";
import { createHandler } from "./handler.mjs";

const MAX_BODY_BYTES = 4_096;

/**
 * The buyer's IP. Behind `trustedHops` proxies (TRUST_PROXY), each of which appends the address it saw to
 * X-Forwarded-For, the buyer is that many entries from the right; everything to the left came from the buyer and
 * can say anything, so reading the leftmost entry would let anyone pick a fresh rate-limit bucket per request.
 * With no trusted proxy, the socket's peer.
 */
export function clientIpOf(req, trustedHops = 0) {
  let ip = "";
  if (trustedHops > 0) {
    const hops = String(req.headers["x-forwarded-for"] ?? "")
      .split(",")
      .map((h) => h.trim())
      .filter(Boolean);
    if (hops.length >= trustedHops) ip = hops[hops.length - trustedHops];
  }
  if (!ip) ip = req.socket?.remoteAddress || "";
  return ip.startsWith("::ffff:") ? ip.slice(7) : ip;
}

export function startServer({ env = process.env, port = Number(env.PORT ?? 8789), host = env.HOST ?? "127.0.0.1", deps = {} } = {}) {
  const handle = createHandler(env, deps);
  // TRUST_PROXY: how many proxies in front append to X-Forwarded-For (0: none; 1: one reverse proxy or tunnel).
  const trustProxy = Math.max(0, Math.floor(Number(env.TRUST_PROXY ?? 0)) || 0);
  const server = http.createServer(async (req, res) => {
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
          res.writeHead(413, { "content-type": "application/json" }).end(JSON.stringify({ error: "The request is too large." }));
          return;
        }
        chunks.push(chunk);
      }
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) {
        if (Array.isArray(value)) for (const v of value) headers.append(name, v);
        else if (value !== undefined) headers.set(name, value);
      }
      const method = req.method ?? "GET";
      const request = new Request(new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`), {
        method,
        headers,
        body: method === "GET" || method === "HEAD" || method === "OPTIONS" ? undefined : Buffer.concat(chunks),
      });
      const response = await handle(request, { clientIp: clientIpOf(req, trustProxy) });
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch {
      if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Unexpected error." }));
    }
  });
  server.listen(port, host);
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = startServer();
  server.on("listening", () => {
    const { address, port } = server.address();
    console.log(`[onramp-session] listening on http://${address}:${port} for ${process.env.ALLOWED_ORIGINS || "no origins (set ALLOWED_ORIGINS)"}`);
  });
}
