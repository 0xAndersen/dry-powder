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

/** The buyer's IP: the first X-Forwarded-For hop behind a trusted proxy, else the socket's peer. */
export function clientIpOf(req, trustProxy) {
  const forwarded = trustProxy ? String(req.headers["x-forwarded-for"] ?? "").split(",")[0]?.trim() : "";
  const ip = forwarded || req.socket.remoteAddress || "";
  return ip.startsWith("::ffff:") ? ip.slice(7) : ip;
}

export function startServer({ env = process.env, port = Number(env.PORT ?? 8789), host = env.HOST ?? "127.0.0.1", deps = {} } = {}) {
  const handle = createHandler(env, deps);
  const trustProxy = env.TRUST_PROXY === "1";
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
