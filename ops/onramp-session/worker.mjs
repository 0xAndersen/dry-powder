// Cloudflare Worker entry for the card-payment session server (handler.mjs). Deploy with wrangler (see README.md):
// the provider's secrets go in with `wrangler secret put`, never in wrangler.toml.
//
// Rate limit: with a Workers rate-limiting binding named RATE_LIMITER the count is shared across Cloudflare's edge;
// without one each isolate counts on its own, which is weaker.
import { createHandler } from "./handler.mjs";

let cached = null;

/** Cloudflare's binding: limit({ key }) -> { success }. */
const bindingLimiter = (binding) => ({
  async take(key) {
    const { success } = await binding.limit({ key });
    return { ok: success, retryAfter: success ? 0 : 60 };
  },
});

export default {
  async fetch(request, env) {
    if (!cached || cached.env !== env) {
      cached = { env, handle: createHandler(env, env.RATE_LIMITER?.limit ? { limiter: bindingLimiter(env.RATE_LIMITER) } : {}) };
    }
    // Set by Cloudflare for every request; it is what Transak asks for as the buyer's IP.
    return cached.handle(request, { clientIp: request.headers.get("cf-connecting-ip") ?? "" });
  },
};
