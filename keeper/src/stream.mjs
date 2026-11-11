// One exchange WebSocket, kept open for as long as the keeper runs.
//
// - (Re)connects with exponential backoff and jitter (minBackoffMs doubling up to maxBackoffMs), reset once a
//   connection has stayed up for `stableMs`.
// - Sends the venue's subscriptions on every connect (`onOpen`), so a reconnect resubscribes by itself.
// - A socket that delivers nothing for `staleMs` (no data, no heartbeat) is treated as dead: closed and
//   reopened. A half-open TCP connection would otherwise look connected and freeze the venue's prices.
// - Optional application-level pings (`ping`, every `pingMs`) for venues that only talk when the book moves.
//
// Uses Node's built-in WebSocket client (Node 22), so the keeper needs no extra dependency.

const decode = (data) => {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("utf8");
  return String(data);
};

/**
 * @param {object} o
 * @param {string} o.name             for logs and /health
 * @param {string} o.url              ws:// or wss://
 * @param {(send: (msg: unknown) => boolean) => void} [o.onOpen]  subscribe here (runs on every connect)
 * @param {(msg: any, ctx: { send: (msg: unknown) => boolean, reconnect: (reason: string) => void }) => void} o.onMessage
 *                                    parsed JSON (the raw text when it is not JSON)
 * @param {() => unknown} [o.ping]     application-level ping message
 */
export function openStream({
  name,
  url,
  onOpen = () => {},
  onMessage = () => {},
  ping = null,
  pingMs = 0,
  staleMs = 10_000,
  connectTimeoutMs = 10_000,
  minBackoffMs = 500,
  maxBackoffMs = 30_000,
  stableMs = 30_000,
  WebSocketImpl = globalThis.WebSocket,
  log = () => {},
  now = Date.now,
}) {
  if (typeof WebSocketImpl !== "function") throw new Error("no WebSocket client (Node 22 or later has one built in)");
  const status = { name, url, state: "connecting", connects: 0, reconnects: 0, messages: 0, openedAt: 0, lastMessageAt: 0, lastError: null, retryInMs: 0 };
  let sock = null;
  let attempt = 0;
  let stopped = false;
  let retryTimer = null;
  const unref = (t) => (typeof t?.unref === "function" ? t.unref() : t);

  const send = (msg) => {
    if (!sock || sock.readyState !== 1) return false;
    try {
      sock.send(typeof msg === "string" ? msg : JSON.stringify(msg));
      return true;
    } catch {
      return false;
    }
  };

  function schedule(delay) {
    clearTimeout(retryTimer);
    status.retryInMs = Math.round(delay);
    retryTimer = unref(setTimeout(connect, delay));
  }

  function connect() {
    if (stopped) return;
    status.state = "connecting";
    status.retryInMs = 0;
    let ws;
    let done = false;
    let watch = null;
    let pinger = null;
    let connectTimer = null;
    // Ends this socket once (whatever reported it first: close, error, silence, timeout) and plans the next one.
    const end = (reason, delay) => {
      if (done) return;
      done = true;
      clearTimeout(connectTimer);
      clearInterval(watch);
      clearInterval(pinger);
      if (ws) {
        ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
        try {
          ws.close();
        } catch {
          // Already closing.
        }
      }
      if (sock === ws) sock = null;
      if (stopped) return;
      const wasUp = status.state === "open";
      status.state = "closed";
      status.lastError = reason;
      // A connection that held for a while starts the backoff again from the bottom.
      if (wasUp && now() - status.openedAt >= stableMs) attempt = 0;
      const wait = delay ?? Math.min(maxBackoffMs, minBackoffMs * 2 ** attempt) * (0.5 + Math.random() / 2);
      attempt += 1;
      status.reconnects += 1;
      log("stream", `${name}: ${reason}; reconnecting in ${Math.round(wait)} ms`);
      schedule(wait);
    };
    try {
      ws = new WebSocketImpl(url);
    } catch (e) {
      end(`cannot connect: ${e?.message ?? e}`);
      return;
    }
    sock = ws;
    try {
      ws.binaryType = "arraybuffer";
    } catch {
      // Not every implementation lets it be set.
    }
    connectTimer = unref(setTimeout(() => end(`no connection after ${connectTimeoutMs} ms`), connectTimeoutMs));
    ws.onopen = () => {
      clearTimeout(connectTimer);
      status.state = "open";
      status.connects += 1;
      status.openedAt = now();
      status.lastMessageAt = now();
      try {
        onOpen(send);
      } catch (e) {
        status.lastError = `subscribe: ${e?.message ?? e}`;
      }
      watch = unref(
        setInterval(() => {
          const quiet = now() - status.lastMessageAt;
          if (quiet > staleMs) end(`silent for ${quiet} ms`);
        }, Math.max(50, Math.min(1_000, Math.floor(staleMs / 4)))),
      );
      if (ping && pingMs > 0) pinger = unref(setInterval(() => send(ping()), pingMs));
    };
    ws.onmessage = (ev) => {
      status.lastMessageAt = now();
      status.messages += 1;
      const text = decode(ev.data);
      let msg = text;
      try {
        msg = JSON.parse(text);
      } catch {
        // Not JSON: hand over the text.
      }
      try {
        onMessage(msg, { send, reconnect: (reason) => end(reason, minBackoffMs) });
      } catch (e) {
        // One message the parser does not understand must not take the stream down.
        status.lastError = `message: ${e?.message ?? e}`;
      }
    };
    // Node's client reports a refused handshake (a non-101 answer) with an error and no close, leaving the socket
    // "connecting" for ever; any error therefore ends the socket here (a close that follows is ignored).
    ws.onerror = (ev) => end(`error: ${ev?.message ?? ev?.error?.message ?? "unknown"}`);
    ws.onclose = (ev) => end(`closed${ev?.code ? ` (${ev.code}${ev.reason ? ` ${ev.reason}` : ""})` : ""}`);
  }

  connect();
  return {
    name,
    send,
    /** Open and talking within `staleMs`. */
    healthy: () => status.state === "open" && now() - status.lastMessageAt <= staleMs,
    status: () => ({ ...status, lastMessageAgoMs: status.lastMessageAt ? now() - status.lastMessageAt : null }),
    close() {
      stopped = true;
      clearTimeout(retryTimer);
      status.state = "stopped";
      const ws = sock;
      sock = null;
      if (ws) {
        ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
        try {
          ws.close();
        } catch {
          // Already closed.
        }
      }
    },
  };
}
