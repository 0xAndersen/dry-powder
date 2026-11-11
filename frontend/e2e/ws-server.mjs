// The server side of a WebSocket (RFC 6455: handshake, masked client frames, unmasked server frames, ping/pong,
// close), enough for the mock exchange feeds, with no dependency. Not for production use.
import { createHash } from "node:crypto";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function frame(opcode, payload) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const n = body.length;
  let head;
  if (n < 126) head = Buffer.from([0x80 | opcode, n]);
  else if (n < 65_536) head = Buffer.from([0x80 | opcode, 126, n >> 8, n & 255]);
  else {
    head = Buffer.alloc(10);
    head[0] = 0x80 | opcode;
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(n), 2);
  }
  return Buffer.concat([head, body]);
}

/**
 * Accepts WebSocket upgrades on `path` of an existing HTTP server. `onClient(client)` runs for each connection;
 * set `client.onMessage = (msg) => ...` to receive parsed JSON (or text) and `client.onClose` to hear it go.
 */
export function acceptWebSockets(server, path, onClient) {
  server.on("upgrade", (req, socket) => {
    if (new URL(req.url, "http://x").pathname !== path) {
      socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    const accept = createHash("sha1").update(String(req.headers["sec-websocket-key"]) + GUID).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.setNoDelay(true);
    let buf = Buffer.alloc(0);
    let parts = [];
    const client = {
      open: true,
      onMessage: null,
      onClose: null,
      send(msg) {
        if (!client.open) return false;
        socket.write(frame(0x1, typeof msg === "string" ? msg : JSON.stringify(msg)));
        return true;
      },
      close() {
        if (!client.open) return;
        client.open = false;
        socket.end(frame(0x8, Buffer.from([0x03, 0xe8])));
      },
    };
    socket.on("close", () => {
      client.open = false;
      client.onClose?.();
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
          client.close();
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
        client.onMessage?.(msg);
      }
    });
    onClient(client, req);
  });
}
