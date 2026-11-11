// A small WebSocket server (RFC 6455: handshake, masked client frames, unmasked server frames, ping/pong, close)
// for the keeper's tests, so they need no dependency and no network. Not for production use.
import { createHash } from "node:crypto";
import { createServer } from "node:http";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function frame(opcode, payload) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const n = body.length;
  const head = n < 126 ? Buffer.from([0x80 | opcode, n]) : n < 65_536 ? Buffer.from([0x80 | opcode, 126, n >> 8, n & 255]) : Buffer.concat([Buffer.from([0x80 | opcode, 127]), (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(n)); return b; })()]);
  return Buffer.concat([head, body]);
}

/**
 * Starts a server on 127.0.0.1 (a free port unless `port` is given). `onConnection(client, req)` runs for each
 * client; `client.onMessage = (msg) => ...` receives parsed JSON (or text). `refuse` (a function of the request)
 * answers the upgrade with HTTP 503 instead, for reconnect tests.
 */
export function startWsServer({ onConnection = () => {}, refuse = () => false, port = 0 } = {}) {
  const clients = new Set();
  const server = createServer((req, res) => res.writeHead(426).end());
  server.on("upgrade", (req, socket) => {
    if (refuse(req)) {
      socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    const accept = createHash("sha1").update(String(req.headers["sec-websocket-key"]) + GUID).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.setNoDelay(true);
    let buf = Buffer.alloc(0);
    let parts = [];
    const client = {
      url: req.url,
      received: [],
      onMessage: null,
      open: true,
      send(msg) {
        if (!client.open) return false;
        socket.write(frame(0x1, typeof msg === "string" ? msg : JSON.stringify(msg)));
        return true;
      },
      /** Clean close (close frame, then the socket). */
      close(code = 1000) {
        if (!client.open) return;
        client.open = false;
        const b = Buffer.alloc(2);
        b.writeUInt16BE(code);
        socket.end(frame(0x8, b));
      },
      /** Drops the TCP connection without a close frame. */
      terminate() {
        client.open = false;
        socket.destroy();
      },
    };
    clients.add(client);
    socket.on("close", () => {
      client.open = false;
      clients.delete(client);
    });
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        if (buf.length < 2) return;
        const fin = (buf[0] & 0x80) !== 0;
        const opcode = buf[0] & 0x0f;
        const masked = (buf[1] & 0x80) !== 0;
        let len = buf[1] & 0x7f;
        let at = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          at = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2));
          at = 10;
        }
        const maskAt = at;
        if (masked) at += 4;
        if (buf.length < at + len) return;
        const payload = Buffer.from(buf.subarray(at, at + len));
        if (masked) for (let i = 0; i < payload.length; i += 1) payload[i] ^= buf[maskAt + (i % 4)];
        buf = buf.subarray(at + len);
        if (opcode === 0x8) {
          if (client.open) {
            client.open = false;
            socket.end(frame(0x8, payload.subarray(0, 2)));
          }
          return;
        }
        if (opcode === 0x9) {
          socket.write(frame(0xa, payload));
          continue;
        }
        if (opcode === 0xa) continue;
        parts.push(payload);
        if (!fin) continue;
        const text = Buffer.concat(parts).toString("utf8");
        parts = [];
        let msg = text;
        try {
          msg = JSON.parse(text);
        } catch {
          // Plain text.
        }
        client.received.push(msg);
        client.onMessage?.(msg);
      }
    });
    onConnection(client, req);
  });
  return new Promise((resolve) => {
    server.listen(port, "127.0.0.1", () => {
      const { port: p } = server.address();
      resolve({
        port: p,
        url: `ws://127.0.0.1:${p}`,
        clients,
        /** Sends `msg` to every open client. */
        broadcast: (msg) => {
          for (const c of clients) c.send(msg);
        },
        close: () =>
          new Promise((r) => {
            for (const c of clients) c.terminate();
            server.close(() => r());
          }),
      });
    });
  });
}

/** Resolves once `cond()` holds (polled), or rejects after `timeoutMs`. */
export async function waitFor(cond, timeoutMs = 5_000, label = "condition") {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const v = await cond();
    if (v) return v;
    if (Date.now() > until) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}
