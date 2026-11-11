# Card payments

A new trader can buy USDC on Arc with a debit card, Apple Pay or Google Pay without leaving the app: the funds
sheet's **Card** tab. On a test deployment the same tab is a clearly labelled practice version that asks for
nothing and moves no real money.

## What a trader sees

1. **Where it is.** Funds sheet, **Card** tab. The Add tab links to it for anyone without funds, and on a live
   deployment so does the sign-in sheet's "no gas yet" notice (on Arc, USDC is also the gas). The tab is hidden on a
   live deployment that has no card provider set up.
2. **How much.** $50, $100, $250 or $500, or any amount from $10 to $5,000 (the provider may set lower limits for a
   new customer).
3. **What it costs and what is asked.** Before paying, the tab says who processes the payment, its fee, and which
   identity checks the provider makes, in plain words (below).
4. **Pay with card or Apple Pay.** The provider's payment window opens inside the sheet (or, on request, in a
   separate window). The trader pays there; Dry Powder never sees the card or the identity documents.
5. **Waiting for your payment**, then **USDC arrived: 239.10 on Arc** once the balance on chain shows it, and
   **Start trading**.

## How it works

The app is a static site, so everything that needs a secret lives in one small optional server
([`ops/onramp-session`](../ops/onramp-session/README.md)). Three providers sit behind one interface in
[`frontend/src/lib/onramp.ts`](../frontend/src/lib/onramp.ts) (`available(cfg)`, `start({ address, amount })`, a
stream of events), chosen from the deployment's settings:

| Provider | Offered when | Pays through | USDC lands | Server needed |
| --- | --- | --- | --- | --- |
| `practice` | any test deployment (test collateral), and only there | nothing: simulated | the deployment's test collateral, in the wallet or the instant-trading account | no |
| `session` | live deployment with `onrampSessionUrl` | Transak, or Circle's Arc Onramp Kit (cards by Transak) | USDC on Arc, at the trader's address | yes: `ops/onramp-session` |
| `ramp` | live deployment on Arc mainnet with `rampHostApiKey` | Ramp Network | USDC on Base, then moved to Arc with CCTP | no |

A test deployment never shows a live provider, whatever is configured: real money must not be asked for next to
test funds. On a live deployment the session provider comes first (one hop, straight to Arc); with both set, the
trader can switch to Ramp ("Through Base").

**Arrival is read from the chain.** When a payment starts, the tab snapshots the balance the USDC will land in
(Arc's USDC at `0x3600…0000` for a real purchase; the test collateral for practice) and polls it every few seconds.
A deposit counts once the balance has risen by at least the payment less the worst-case fee (10% plus $2 for live
providers, exact for practice), or by anything at all once the provider's window has said the order went through
(the trader may have changed the amount there). The window's events are hints only: they can never make a deposit
appear that the chain does not show. A purchase still on its way is remembered in the browser, so closing the sheet
or reloading keeps watching for up to 30 minutes.

**The session provider**: the app asks the deployment's session server for a payment window for this address and
amount; the server creates it with the provider's secret key and returns its URL, single-use and valid for 5
minutes. The app shows it in an iframe with `allow="camera; microphone; payment"` (identity checks need the camera,
Apple Pay and Google Pay need `payment`) and the default referrer policy, which the provider uses to check the
domain. It reads Transak's window events (`TRANSAK_ORDER_SUCCESSFUL` and the rest) only from that frame and that
origin. "Open it in a new window instead" creates a fresh session in a pop-up that has no handle back to the app.
Inside the trade widget (the funds sheet in another site's frame) the window always opens that way: a frame on a
third party's page gets no camera, microphone or payment to pass on, and Transak does not run nested in one.

**Ramp**: Ramp's hosted window opens in a pop-up with the browser wallet's address and USDC on Base preselected
(Ramp's key is publishable, so no server). Once the USDC shows on Base, "Move it to Arc" runs the app's existing
CCTP flow (`lib/cctp.ts`, Circle's mainnet contracts for a burn from Base): one confirmation in the browser wallet,
paid in ETH on Base, then Circle's Forwarding Service mints on Arc, so no Arc gas is needed. The tab confirms the
arrival on Arc the same way.

What the app refuses: a session server that is not https (http only on this machine, for testing); a payment window
on any host but the provider's (`WIDGET_HOSTS`); card settings from the page's URL (a crafted link cannot point a
trader at another payment server); window messages from any other frame or origin.

## Providers, fees and identity checks

Gathered on 2026-11-11 from the providers' public pages; the provider's window always shows the exact total before
the trader pays.

| | Transak | Circle Arc Onramp Kit | Ramp Network |
| --- | --- | --- | --- |
| Methods | debit and credit cards, Apple Pay, Google Pay | debit cards, Apple Pay, Google Pay (no credit cards); bank transfer in some US states and EU countries | cards, Apple Pay, Google Pay |
| Where | 60+ countries (third-party count); some US states restrict some tokens | US, UK and EU at launch | US, EU, UK; no stablecoins in Texas |
| Fee | 3.99% + $1 by card or Apple Pay, 3.99% by Google Pay, plus a spread of up to 2.5% in the rate | none from Circle; the card processor and banks may charge fees or a spread | up to about 3.9% by card (third-party summary), plus the CCTP leg: Circle's small fee and ETH gas on Base |
| Identity | up to $200: name, date of birth, address, phone (and SSN in the US), about 30 seconds; up to $25,000: plus a photo ID and a selfie | 18 or over, in a supported country; checked by Circle's partners (Socure, Transak) | an ID document for every purchase in the US and EU |
| Delivers | USDC on Arc | USDC (or EURC) on Arc | USDC on Base |

## On testnet: what is simulated

No provider's sandbox delivers anything to Arc testnet (Transak's and MoonPay's deliver their own test tokens on
Sepolia-family chains), so a test deployment gets the practice version instead:

- It is titled **Practice deposit (simulated)** and says in one line what the tab does in Live mode.
- It never asks for card details or any personal data, and contacts no provider: the amount is its only field.
- **Add practice dollars** mints that amount of the deployment's test collateral to the trader, with the app's own
  mint helper: into the instant-trading account when it is on (signed by the trading key, no wallet prompt),
  otherwise to the wallet (one confirmation).
- The tab then waits for the deposit exactly as for a real purchase: same snapshot, same polling, same arrival rule,
  same "arrived" message and next step.
- Simulated: the payment, the provider's window, its fees and identity checks. Real: the transaction and the
  balance it changes. Gas is not part of it: on testnet it still comes from [Circle's faucet](https://faucet.circle.com),
  which is why the sign-in sheet's "no gas" notice does not link to the practice deposit.

## Switching on real card payments

The owner's checklist; details in [`ops/onramp-session/README.md`](../ops/onramp-session/README.md).

1. A live deployment (real USDC collateral, `collateral` not `test` in the deployment file).
2. A business account with Transak or Circle, through their business verification, with API keys.
3. The app's domain registered with the provider (Transak checks the domain a window is opened from).
4. The session server deployed over https with the provider's secret, `ALLOWED_ORIGINS` set to the app's origin, and
   its outbound IP whitelisted with Transak.
5. `"onrampSessionUrl": "https://…"` in the deployment file (or `config.json`, or `ONRAMP_SESSION_URL`).
6. Optionally Ramp as the no-server fallback: a Ramp host key in `"rampHostApiKey"` (Arc mainnet only).
7. A staging run (the window opens, the address is locked), then one small real purchase watched to the end.

## Settings

| `config.json` / deployment file | Server build environment | URL parameter | Meaning |
| --- | --- | --- | --- |
| `onrampSessionUrl` | `ONRAMP_SESSION_URL` | none | the session server; absent hides the session provider |
| `rampHostApiKey` | `RAMP_HOST_API_KEY` | none | Ramp's publishable host key; absent hides Ramp |

`frontend/scripts/config-from-deployment.mjs` copies both from the deployment file into the static bundle's
`config.json`.

## Not verified yet

- **No real purchase has been made through the app.** The practice version runs in the e2e suite
  (`frontend/e2e/steps/card.mjs`); the live providers are covered by unit tests against fake servers and windows.
- **Circle's Arc Onramp Kit**: its docs could not be read, so the session server's Kit call is not written (it
  answers 501 and the app shows card payments as unavailable). Its window's host and event names are unknown; the
  app accepts Transak's events from it and otherwise relies on the balance.
- **Transak**: the session call, its headers and most of its parameters are confirmed; the access-token call, four
  parameters (`walletAddress`, `network`, `disableWalletAddressForm`, `productsAvailed`) and Arc's network code are
  not (`CHECK` in `ops/onramp-session/providers.mjs`).
- **Ramp**: the hosted window's parameter names and the `BASE_USDC` code are from Ramp's configuration docs as
  summarised, not checked (`rampWidgetUrl` in `lib/onramp.ts`). The CCTP leg uses Circle's mainnet CCTP V2
  addresses (the ones Arc's docs list, same on every EVM mainnet) and Base's native USDC; verify both before
  enabling Ramp.
- Apple Pay and Google Pay inside the embedded window depend on the browser supporting payments in a cross-origin
  frame (older Safari versions do not; not tested here). Where the embedded window cannot take a payment, "Open it
  in a new window instead" is the way out; that window sends the app no events, and the balance still confirms.

## Code map

```
frontend/src/lib/onramp.ts                      providers, arrival rule, window events, session server client, Ramp URL
frontend/src/components/onboarding/card-tab.tsx the Card tab, the Add-tab prompt, the sign-in sheet's button
frontend/src/lib/cctp*.ts                       the CCTP leg (mainnet contracts for a burn from Base)
frontend/test/onramp.test.mjs                   unit tests
frontend/e2e/steps/card.mjs                     e2e: the practice deposit, into the wallet and the trading account
ops/onramp-session/                             the session server (Cloudflare Worker or Node) and its tests
```
