import type { Venue } from "./depth";

/** The exchanges' public WebSocket endpoints (no key, no account). */
export const VENUE_WS: Record<Venue, string> = {
  coinbase: "wss://ws-feed.exchange.coinbase.com",
  kraken: "wss://ws.kraken.com/v2",
  bitstamp: "wss://ws.bitstamp.net",
};

/** What a venue socket does when it opens and with each JSON frame. */
export type SocketHandlers = { open: (ws: WebSocket) => void; message: (data: unknown, ws: WebSocket) => void };

/**
 * A WebSocket to an exchange's public feed that reconnects with backoff (1 s, doubling to 30 s) until closed.
 * Frames that are not JSON (heartbeats, binary) are skipped. Returns its closer. Shared by the depth view's book feeds
 * and the chart's ticker median.
 */
export function reconnecting(url: string, handlers: SocketHandlers, onState: (connected: boolean) => void): () => void {
  let ws: WebSocket | null = null;
  let closed = false;
  let attempt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const open = () => {
    if (closed) return;
    try {
      ws = new WebSocket(url);
    } catch {
      timer = setTimeout(open, Math.min(30_000, 1_000 * 2 ** attempt++));
      return;
    }
    const socket = ws;
    socket.onopen = () => {
      attempt = 0;
      onState(true);
      handlers.open(socket);
    };
    socket.onmessage = (event) => {
      try {
        handlers.message(JSON.parse(String(event.data)), socket);
      } catch {
        // A frame we do not read (heartbeats, binary): skipped.
      }
    };
    socket.onclose = () => {
      onState(false);
      if (!closed) timer = setTimeout(open, Math.min(30_000, 1_000 * 2 ** attempt++));
    };
    socket.onerror = () => {
      try {
        socket.close();
      } catch {
        // Already closing.
      }
    };
  };
  open();
  return () => {
    closed = true;
    if (timer) clearTimeout(timer);
    try {
      ws?.close();
    } catch {
      // Already closed.
    }
  };
}
