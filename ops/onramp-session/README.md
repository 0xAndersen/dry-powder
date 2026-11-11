# Card-payment session server

The one server-side piece of the app's card payments (the funds sheet's **Card** tab; how it all works is in
[`docs/card-payments.md`](../../docs/card-payments.md)). Card, Apple Pay and Google Pay purchases that deliver USDC
straight to Arc go through Transak or Circle's Arc Onramp Kit, and both create each payment window from a backend
with a secret key. This server does that and nothing else. The app itself stays a static site.

```
app (Card tab) --POST {address, amount}--> this server --secret key--> provider: single-use payment window
app <------------- { widgetUrl } ---------
app shows the window in the sheet; the buyer pays; the provider sends USDC to the address on Arc
app watches the address's USDC balance on Arc until it rises (the window's events are only hints)
```

Two entry points, one handler, no framework and no dependencies:

| File | Runs on |
| --- | --- |
| `handler.mjs` | the shared handler: CORS, input checks, rate limit, errors (Web `Request` / `Response`) |
| `providers.mjs` | the provider calls, the only provider-specific code (see "Before going live") |
| `worker.mjs` | Cloudflare Workers (`wrangler.example.toml`) |
| `server.mjs` | Node 20+ on any host (`.env.example`) |

## What the owner must set up

1. **Choose the provider.**
   - **Transak**: cards (debit and credit), Apple Pay, Google Pay; live on Arc since its mainnet launch.
   - **Circle's Arc Onramp Kit**: debit cards, Apple Pay and Google Pay through Transak, bank transfers in some
     places; US, UK and EU; no fee from Circle. Its server call is not written yet (see below).
2. **Open a business account with the provider and pass its business verification (KYB).** Transak: partner
   onboarding in its dashboard, then the staging API key and secret, and production ones once approved. Circle: a
   Circle developer account with an API key, and business verification, which card and mobile-wallet payments need.
3. **Register the app's domain with the provider.** In production Transak checks that the payment window is opened
   from the domain the session was created for (`referrerDomain`, which this server takes from the browser's
   `Origin`). For the Pages app that is `0xandersen.github.io`; a custom domain keeps it stable.
4. **Give the provider the server's outbound IP** if it whitelists IPs (Transak does). A Worker's outbound IPs are
   Cloudflare's shared ranges, so for Transak run `server.mjs` on a host with a fixed IP (a small VM), unless your
   Cloudflare plan has dedicated egress IPs.
5. **Deploy this server over https** (below) with `ALLOWED_ORIGINS` set to the app's origin.
6. **Tell the app where it is**: `"onrampSessionUrl": "https://pay.example/session"` in the deployment file
   (`frontend/scripts/config-from-deployment.mjs` copies it into `config.json`), or in `config.json` directly, or
   `ONRAMP_SESSION_URL` for the server build. The app never takes it from the page's URL. On a test deployment the
   Card tab stays the practice version whatever is set.
7. **Test in staging first** (`TRANSAK_ENV=staging`: test card `4242 4242 4242 4242`, identity checks approved at
   once). Staging delivers a test token on Sepolia-family testnets, not USDC on Arc, so the app will not see a
   deposit arrive: use it to check that the window opens, the address is locked and the amount carries over. Then
   one small real purchase in production, watched to the end.

## Run it

Node (a VM, a container; behind a TLS proxy such as Caddy, or a tunnel):

```sh
cd ops/onramp-session
cp .env.example .env          # fill in the provider's key and secret, ALLOWED_ORIGINS
node --env-file=.env server.mjs
# behind one proxy or tunnel that appends to X-Forwarded-For: TRUST_PROXY=1 (the number of such proxies), so limits
# and the provider see the buyer's IP. It is read that many entries from the right: anything further left came from
# the buyer and is ignored.
```

Cloudflare Workers:

```sh
cd ops/onramp-session
cp wrangler.example.toml wrangler.toml   # set the vars; ALLOWED_ORIGINS especially
npx wrangler secret put TRANSAK_API_SECRET
npx wrangler deploy
```

Check it: `curl https://pay.example/health` gives `{"ok":true,"provider":"transak","ready":true}`.

## API

| Request | Answer |
| --- | --- |
| `GET <path>` | `{ provider, minAmount, maxAmount, currencies }`. The app reads this when the Card tab opens; anything else hides the card option ("not reachable right now"). |
| `POST <path>` `{ address, amount, currency }` | `{ widgetUrl, provider, expiresAt }`: a payment window for `amount` dollars (`"250.00"`) of USDC to `address` on Arc. Single-use, valid 5 minutes. |
| `OPTIONS <path>` | CORS preflight for an allowed origin. |
| `GET /health` | `{ ok, provider, ready }`, from anywhere, for monitoring. |

Errors are `{ error }` with a sentence the app shows as is: 400 (bad address, amount or currency), 403 (origin not
allowed), 413, 415, 429 (rate limit, with `Retry-After`), 501 (provider call not written yet), 502 (the provider
failed), 503 (not configured).

## Settings

| Variable | Default | |
| --- | --- | --- |
| `ONRAMP_PROVIDER` | none | `transak` or `arc-onramp-kit` |
| `TRANSAK_API_KEY`, `TRANSAK_API_SECRET` | none | Transak partner key and secret (the secret is a secret: `wrangler secret`, a secret store, a `.env` outside git) |
| `TRANSAK_ENV` | `production` | `staging` uses Transak's staging hosts |
| `TRANSAK_NETWORK` | `arc` | Transak's network code for Arc (confirm it, below) |
| `CIRCLE_API_KEY` | none | for the Arc Onramp Kit, once its call is written |
| `ALLOWED_ORIGINS` | none | the app's origins, exactly as browsers send them (`https://0xandersen.github.io`), comma-separated |
| `MIN_AMOUNT_USD`, `MAX_AMOUNT_USD` | `10`, `5000` | per payment; the app also caps at 10 to 5,000 |
| `FIAT_CURRENCIES` | `USD` | currencies a purchase may be priced in |
| `RATE_LIMIT`, `RATE_LIMIT_WINDOW_SECONDS` | `10`, `600` | sessions per client IP per window |
| `PORT`, `HOST`, `TRUST_PROXY` | `8789`, `127.0.0.1`, `0` | Node only; `TRUST_PROXY` is the number of proxies in front that append to X-Forwarded-For |

On Workers the rate limit counts per isolate unless a rate-limiting binding named `RATE_LIMITER` is configured
(commented out in `wrangler.example.toml`).

## Before going live

The provider calls are isolated in `providers.mjs`. What was and was not confirmed against public docs:

- **Transak, confirmed** (docs.transak.com, 2026-11-11): the session call (`POST /api/v2/auth/session` on
  `api-gateway.transak.com`, staging `api-gateway-stg.transak.com`), its headers (`access-token`, `x-api-key`,
  `x-user-ip`), the `widgetParams` wrapper with `apiKey`, `referrerDomain`, `cryptoCurrencyCode`, `fiatAmount` and
  `fiatCurrency`, the reply `data.widgetUrl`, single use and 5 minutes; that refreshing the access token invalidates
  the previous one; the window's events (`event_id`: `TRANSAK_ORDER_SUCCESSFUL` and the rest) and the iframe's
  `allow="camera;microphone;payment"`.
- **Transak, not confirmed** (marked `CHECK` in the code):
  - the Refresh Access Token call: assumed `POST https://api.transak.com/partners/api/v2/refresh-token`, header
    `api-secret`, body `{ apiKey }`, reply `data.accessToken` and `data.expiresAt`;
  - `walletAddress`, `network`, `disableWalletAddressForm` and `productsAvailed` inside `widgetParams` (Transak's
    old query parameters, which moved there);
  - Arc's network code, assumed `arc` (`TRANSAK_NETWORK`).
  Check these in staging: the window must open with the address locked and Arc USDC selected.
- **Circle's Arc Onramp Kit, not written**: its pages could not be read, so `arcOnrampKitWidgetUrl` refuses (501)
  instead of guessing. Fill it in from Circle's Kit docs; if the Kit hands the browser a token for its own SDK
  rather than a URL, `startSession` in `frontend/src/lib/onramp.ts` needs the matching change. Also add the Kit
  window's host to `WIDGET_HOSTS` there if it is not on transak.com, circle.com or arc.io.
- **Token sharing**: each process (each Worker isolate) keeps its own Transak access token, and refreshing one
  invalidates the others. The handler refreshes once and retries on a 401, which is enough for one Node process or a
  few isolates; for a busy Worker keep the token in KV or a Durable Object instead.

## Security

- The secret key stays here. The browser only ever sees a single-use window URL on the provider's host, and the app
  refuses any other host (`WIDGET_HOSTS` in `frontend/src/lib/onramp.ts`).
- CORS keeps other sites from using this server from their visitors' browsers; it is not authentication. The rate
  limit bounds everyone else, and each window is useless without paying the provider.
- Nothing is stored. Addresses and amounts go to the provider and are never logged; failures log only their cause.
- The provider's own checks (identity, sanctions, card risk) decide who may pay. Dry Powder never sees card numbers
  or identity documents.

## Tests

```sh
node --test ops/onramp-session/test/*.test.mjs
```

CORS, input checks, the rate limit, the Transak calls against a fake upstream (headers, body, token reuse and
refresh), failure handling, and both entry points over real requests.
