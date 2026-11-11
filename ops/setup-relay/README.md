# One-signature set-up relay

The server behind the app's sign-to-trade set-up ([`docs/sign-to-trade.md`](../../docs/sign-to-trade.md)). A new
trader signs one message in their wallet, on any network and with no gas; this relay sends
`AgentAccountFactory.createAccountWithAgentBySig` for them, paying the gas and sending the new trading key a little
gas of its own. On a practice deployment it then mints the practice dollars into the account.

```
app: new key in the browser, nonces(owner), the message      wallet: personal_sign (no gas, no network switch)
app --POST /setup {owner, agent, expiry, maxLeverage, maxMargin, deadline, signature}--> relay
relay: checks, recovers the signer at nonces(owner), eth_call, then sends from its own key (+ AGENT_GAS to the key)
relay (practice): TestUSDC.mint(account, 10,000)
app <---------- { ok, account, txHash, practice } ---------- relay;  app reads the account and turns trading on
```

The handler is the keeper's (`keeper/src/setup-relay.mjs`): the same code serves `/setup` on the keeper's own port
(testnet, through a tunnel from GitHub Actions; see the doc) and runs here as a stand-alone service.

| File | Runs on |
| --- | --- |
| `../../keeper/src/setup-relay.mjs` | the handler (Web `Request` / `Response`), the checks, the sender and its queue |
| `worker.mjs` | Cloudflare Workers (`wrangler.example.toml`) |
| `server.mjs` | Node 22+ on any host (`.env.example`) |

Both need `npm ci` in `keeper/` (viem; wrangler bundles it from there).

## What the owner must set up

1. **A relayer key**, a hot wallet used only for this (its nonces must not race another sender), holding native
   USDC for gas. It is a host secret: `wrangler secret put RELAYER_KEY`, a secret store, or a `.env` outside git.
   It can be the keeper's derived `role("relayer")` (`DEPLOYER_KEY=… node keeper/scripts/forge-deployment.mjs
   roles` prints its address), but then never run this and the keeper's built-in relay at the same time.
2. **Budget its gas.** A set-up that creates the account costs 1.77M gas (an existing account 122k, the practice
   mint 68k), plus `AGENT_GAS` for the key: at Arc's 20 gwei floor about 0.037 USDC of fees plus 0.02 for the key.
   The default budget, 2 USDC an hour and 20 a day, is about 35 new traders an hour and 350 a day. The limits and
   the budget live in memory, per process: inside the keeper on GitHub Actions that means per keeper run (one every
   5 h 40 min, about 4 a day).
3. **Deploy it over https** (below) with the deployment's addresses and `ALLOWED_ORIGINS` (or `APP_URL`).
4. **Tell the app where it is**: `"setupRelayUrl": "https://relay.example"` in the deployment file
   (`frontend/scripts/config-from-deployment.mjs` copies it into `config.json`), `config.json` directly, or
   `SETUP_RELAY_URL` for the server build. The app never takes it from the page's URL. It appends `/setup` and
   `/setup/health`, checks the health with a 3 s timeout and uses the relay only if it reports the app's own chain
   and factory; otherwise it falls back to the one-transaction set-up.

## Run it

Node (a VM, a container; behind a TLS proxy such as Caddy, or a tunnel):

```sh
(cd keeper && npm ci)
cd ops/setup-relay
cp .env.example .env          # RELAYER_KEY, RPC_URL, DEPLOYMENT or the addresses, ALLOWED_ORIGINS
node --env-file=.env server.mjs
# behind one proxy that appends to X-Forwarded-For (Caddy, nginx, cloudflared): TRUST_PROXY=1, so limits see the client
```

Cloudflare Workers:

```sh
(cd keeper && npm ci)
cd ops/setup-relay
cp wrangler.example.toml wrangler.toml   # the addresses, ALLOWED_ORIGINS
npx wrangler secret put RELAYER_KEY
npx wrangler deploy
```

Check it: `curl https://relay.example/setup/health` gives `{"ok":true,"chainId":5042002,"factory":"0x…",…}`.

## API

| Request | Answer |
| --- | --- |
| `POST /setup` `{ owner, agent, expiry, maxLeverage, maxMargin, deadline, signature }` | `200 { ok: true, owner, agent, account, txHash, agentGas, practice }`; `alreadyDone: true` when the set-up had already landed (front-run or a retry) and the key is approved; `practice` is `{ minted, txHash }` or `{ minted: "0", skipped }` (null on a live deployment) |
| `GET /setup/health` | `{ ok, chainId, factory, relayer, balance, agentGas, practiceDollars, limits }`, from anywhere (CORS headers only for the app) |
| `OPTIONS /setup`, `/setup/health` | CORS preflight, for an allowed origin |

Numbers in a request are JSON numbers (safe integers) or decimal strings: `expiry` and `deadline` Unix seconds,
`maxMargin` 6-decimal units, `signature` 65 bytes hex (`v` 0/1 is taken as 27/28). In answers, native USDC amounts
are decimal strings (`"0.05"`), dollars too (`"10000"`).

Refusals are `{ ok: false, code, error }`, with a sentence the app can show:

| Status | `code` | When |
| --- | --- | --- |
| 400 | `bad-request`, `bad-field` (+ `field`), `bad-json`, `bad-signature` | malformed; a signature that is not 65 bytes |
| 400 | `deadline-passed`, `deadline-too-far` | the deadline is past, or more than 15 minutes ahead |
| 400 | `invalid-policy`, `expiry-too-far`, `leverage-too-high` | expiry past or more than 31 days ahead, leverage 0 or above the venue's largest market maximum, margin 0, the key is the wallet |
| 400 | `signature-expired`, `agent-refused-gas` | the factory's own checks (`SignatureExpired`, `GasTopUpFailed`) |
| 401 | `signature-mismatch`, `invalid-signature` | not this wallet's signature of these settings at its nonce (checked before any gas) |
| 403 | `origin` | not the app's origin |
| 409 | `already-used` | the signature's nonce was used and that key is no longer approved |
| 413, 415 | `too-large`, `content-type` | over 2 KB; not JSON |
| 429 | `rate-ip`, `rate-owner`, `budget-hour`, `budget-day` | the limits below, with `Retry-After` |
| 502 | `simulation-failed`, `send-failed`, `reverted` | the set-up would fail or failed on chain |
| 503 | `relayer-empty`, `rpc-unavailable`, `not-configured` | out of gas, no RPC, or not set up |

## Settings

| Variable | Default | |
| --- | --- | --- |
| `RELAYER_KEY` | none | the relayer's key (a host secret) |
| `RPC_URL`, `RPC_URLS` | none | RPCs, tried in order |
| `DEPLOYMENT` | none | Node only: a deployment file for the next four and `collateral`, `appUrl` |
| `CHAIN_ID`, `AGENT_FACTORY_ADDRESS`, `USDC_ADDRESS`, `ENGINE_LENS_ADDRESS` | from `DEPLOYMENT` | the deployment's values |
| `COLLATERAL` | the deployment's, else `usdc` | `test`: practice (practice dollars on, `AGENT_GAS` 0.02); anything else is live |
| `ALLOWED_ORIGINS`, `APP_URL` | the deployment's `appUrl` origin | origins browsers may call from |
| `DEV` | `0` | `1` also allows `http://localhost:*` and `http://127.0.0.1:*` |
| `AGENT_GAS` | `0.02` practice, `0` live | native USDC forwarded to each new key (0 is allowed); the keeper's gas sponsor tops keys up once their account holds collateral |
| `PRACTICE_DOLLARS` | `10000` | minted once per owner after a practice set-up, unless the account holds that much already; never on live |
| `RELAY_PER_IP_HOUR`, `RELAY_PER_OWNER_DAY` | `5`, `3` | set-ups per client IP per hour and per wallet per day (only sends count for a wallet) |
| `RELAY_GAS_HOUR_USDC`, `RELAY_GAS_DAY_USDC` | `2`, `20` | gas budget per clock hour and UTC day, key gas included |
| `MIN_FEE_GWEI`, `PRIORITY_FEE_GWEI` | `20`, `1` | fees: max(2 x base fee + tip, floor) |
| `PORT`, `HOST` | `8790`, `127.0.0.1` | Node only |
| `TRUST_PROXY` | `0` | Node only: how many proxies in front append to `X-Forwarded-For`; the per-IP limit takes the entry that many from the right (0: the socket's peer). `CF-Connecting-IP` is read only by the Worker, where Cloudflare sets it |

On Workers the per-IP limit counts per isolate unless a rate-limiting binding named `RATE_LIMITER` is configured
(commented out in `wrangler.example.toml`); owner limits and the budget always count per isolate. Signing and
checking take a few milliseconds of CPU per request, so the Workers Paid plan is the safer choice.

## Live deployments

On a deployment whose collateral is not test collateral, practice minting is off whatever `PRACTICE_DOLLARS` says,
and `AGENT_GAS` defaults to 0: the keeper's gas sponsor (`keeper/src/sponsor.mjs`) funds keys once their account
holds collateral, so the relay spends gas only on the set-up itself. Set `AGENT_GAS` to give keys gas of their own.

## Security

- The relayer key can only pay for set-ups: the signature binds the owner, the key, every limit, the chain, the
  factory, the owner's nonce and a deadline, so the relay cannot change any of them or use one twice.
- Each request is checked before any gas: the signer is recovered off-chain from the factory's own `setupMessage`
  (read with `eth_call`) at `nonces(owner)`, and the call is simulated. The relay has no copy of the message's words,
  so it always checks what the factory checks. A contract wallet (ERC-1271) is left to the factory's own check in the
  simulation.
- CORS keeps other sites from using the relay from their visitors' browsers; it is not authentication. The limits
  and the gas budget bound everyone else.
- Signatures are never logged; owners, accounts and transaction hashes are. Nothing is stored: limits, the budget
  and "practice dollars minted" live in memory and reset on a restart.

## Tests

```sh
node --test ops/setup-relay/test/*.test.mjs      # these entries over real requests
(cd keeper && npm test)                          # the handler, and against anvil when Foundry and contracts/out exist
```
