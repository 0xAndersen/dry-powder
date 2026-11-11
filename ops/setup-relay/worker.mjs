// Cloudflare Worker entry for the one-signature set-up relay: the keeper's handler (keeper/src/setup-relay.mjs, which
// wrangler bundles with its viem from keeper/node_modules). See README.md and docs/sign-to-trade.md.
// RELAYER_KEY goes in with `wrangler secret put RELAYER_KEY`, never in wrangler.toml.
//
// Each isolate keeps its own send queue, owner limits and gas budget. With a rate-limiting binding named RATE_LIMITER
// the per-IP limit is shared across Cloudflare's edge. Two isolates sending at the same moment can race for the
// relayer's nonce; the sender retries a lost race, and for steady traffic one Node host (server.mjs) is simpler.
import { relayFromEnv } from "../../keeper/src/setup-relay.mjs";

/** Cloudflare's binding: limit({ key }) -> { success }. */
const bindingLimiter = (binding) => ({
  async peek() {
    return { ok: true, retryAfter: 0 };
  },
  async take(key) {
    const { success } = await binding.limit({ key });
    return { ok: success, retryAfter: success ? 0 : 60 };
  },
});

/** `deps` as relayFromEnv takes them (tests pass a fake chain). */
export function makeWorker(deps = {}) {
  let cached = null;
  return {
    async fetch(request, env) {
      if (!cached || cached.env !== env) {
        try {
          const ipLimiter = env.RATE_LIMITER?.limit ? bindingLimiter(env.RATE_LIMITER) : undefined;
          cached = { env, relay: relayFromEnv(env, { ...deps, ...(ipLimiter ? { ipLimiter } : {}) }) };
        } catch (e) {
          console.error("[setup-relay] not configured:", String(e?.message ?? e));
          return Response.json({ ok: false, code: "not-configured", error: "The set-up relay is not configured." }, { status: 503 });
        }
      }
      // Set by Cloudflare on every request, and not settable by the client through it.
      return cached.relay.handle(request, { clientIp: request.headers.get("cf-connecting-ip") ?? "" });
    },
  };
}

export default makeWorker();
