// How the keeper talks to several public RPC endpoints at once.
//
// Reads race: the endpoint that answered first last time is asked alone, and if it has not answered within
// `hedgeMs` the next one is asked too (at once when one fails), and so on; the first answer wins. A slow endpoint then
// costs `hedgeMs`, not its whole wait. On Arc Testnet the public RPCs answered some reads in 5 to 6 s under load, and
// with the old ordered fallback (15 s timeout, retries) each slow answer stalled the fast loop, so new orders went
// unseen for 8 to 21 s. Sends go to one endpoint at a time, in the same order, moving on only when one fails: a signed
// transaction is the same on every endpoint, and racing it would only produce "already known" noise.

const SEND_METHODS = new Set(["eth_sendRawTransaction", "eth_sendTransaction"]);

/** True for an answer another endpoint would repeat: a revert, or a send the network has already seen. */
export function isFinalRpcError(error) {
  const code = error?.code ?? error?.cause?.code;
  if (code === 3) return true; // execution reverted, with data
  const text = String(error?.details ?? error?.shortMessage ?? error?.message ?? "");
  if (/rate|limit|too many|timeout|timed out|unavailable|gateway|overload/i.test(text)) return false;
  return /execution reverted|nonce too low|already known|replacement transaction underpriced/i.test(text);
}

/**
 * A request function over several endpoints' request functions (`({ method, params }) => Promise`). Returns the
 * function and nothing else; `lead()` reports which endpoint leads now (for logs and tests).
 */
export function hedgedRequest(requests, { hedgeMs = 1_000, isFinal = isFinalRpcError } = {}) {
  const n = requests.length;
  if (n === 0) throw new Error("hedgedRequest: no endpoints");
  let lead = 0;

  async function send(args) {
    let firstError;
    for (let k = 0; k < n; k += 1) {
      const i = (lead + k) % n;
      try {
        const out = await requests[i](args);
        lead = i;
        return out;
      } catch (error) {
        firstError ??= error;
        if (isFinal(error)) throw error;
      }
    }
    throw firstError;
  }

  function read(args) {
    return new Promise((resolve, reject) => {
      let started = 0;
      let failed = 0;
      let done = false;
      let firstError;
      let timer = null;
      const finish = () => {
        done = true;
        if (timer) clearTimeout(timer);
      };
      const schedule = () => {
        if (timer) clearTimeout(timer);
        timer = started < n ? setTimeout(next, hedgeMs) : null;
      };
      function next() {
        if (done || started >= n) return;
        const i = (lead + started) % n;
        started += 1;
        schedule();
        Promise.resolve()
          .then(() => requests[i](args))
          .then(
            (value) => {
              if (done) return;
              finish();
              lead = i;
              resolve(value);
            },
            (error) => {
              if (done) return;
              firstError ??= error;
              failed += 1;
              if (isFinal(error) || failed >= n) {
                finish();
                reject(isFinal(error) ? error : firstError);
                return;
              }
              // This endpoint failed: ask the next one now rather than waiting out the hedge.
              if (started < n) next();
            },
          );
      }
      next();
    });
  }

  const request = (args) => (n === 1 ? requests[0](args) : SEND_METHODS.has(args.method) ? send(args) : read(args));
  request.lead = () => lead;
  return request;
}
