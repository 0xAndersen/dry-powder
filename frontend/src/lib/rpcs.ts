/**
 * Arc's public RPCs (docs.arc.io), by chain, in the order the app reads from them. Arc's own endpoint and QuickNode's
 * share a per-address rate limit that the app's own polling used up, and a browser wallet sends through Arc's
 * endpoint: MetaMask's gas estimate then failed with "rate limit exceeded", and the mint or trade with it. So the app
 * reads from dRPC and Blockdaemon first and leaves Arc's endpoint to the wallet, falling back to it only if both fail.
 */
export const ARC_PUBLIC_RPCS: Readonly<Record<number, readonly string[]>> = {
  5042002: ["https://rpc.drpc.testnet.arc.io", "https://rpc.blockdaemon.testnet.arc.io", "https://rpc.testnet.arc.io", "https://rpc.quicknode.testnet.arc.io"],
  5042: ["https://rpc.mainnet.arc.io"],
};

/**
 * The RPCs the app reads and sends through (not the wallet's), in failover order. A configured RPC that is one of
 * Arc's public ones takes its place in the public order; any other (a private endpoint) goes first.
 */
export function readRpcs(configured: string, chainId: number): string[] {
  const publicOnes = ARC_PUBLIC_RPCS[chainId] ?? [];
  const ordered = publicOnes.includes(configured) ? [...publicOnes] : [configured, ...publicOnes];
  return ordered.filter((u, i, all) => all.indexOf(u) === i);
}

const RATE_LIMIT_TEXT = /rate limit|too many requests/i;

/**
 * An RPC that refused for rate limiting, anywhere in an error's chain: Arc's public endpoint answers -32005 "rate
 * limit exceeded" (others HTTP 429), and MetaMask passes it on as -32603 "Internal JSON-RPC error" with the original
 * under `data`, which viem then reports as a revert with no reason.
 */
export function isRateLimited(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 10 && current && typeof current === "object"; depth += 1) {
    const e = current as { code?: unknown; status?: unknown; data?: unknown; details?: unknown; message?: unknown; shortMessage?: unknown; cause?: unknown };
    if (e.code === -32005 || e.code === 429 || e.status === 429) return true;
    if ([e.details, e.message, e.shortMessage].some((t) => typeof t === "string" && RATE_LIMIT_TEXT.test(t))) return true;
    if (e.data && typeof e.data === "object") {
      const d = e.data as { code?: unknown; message?: unknown };
      if (d.code === -32005 || (typeof d.message === "string" && RATE_LIMIT_TEXT.test(d.message))) return true;
    }
    current = e.cause;
  }
  return false;
}
