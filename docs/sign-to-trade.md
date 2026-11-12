# Sign to trade

A new trader with a browser wallet goes from landing on the app to a filled practice trade in five clicks, with two
wallet prompts: connect, and one signature. No gas, no faucet, no network switch. Without a wallet it is three clicks
and no prompt. The one signature approves a trading key made in the browser, and a relay pays for the transaction.

## What the trader does

On a practice deployment (test collateral), MetaMask on any network, Arc not even added:

| Click | What the trader sees | Behind it |
| --- | --- | --- |
| 1. **Start practicing** | Simple mode's opening section, where a first visit lands | Opens the sign-in sheet |
| 2. **Connect a browser wallet** | Wallet prompt 1: connect | `eth_requestAccounts`, without asking for Arc, because the relay is healthy |
| 3. **Sign once to start** | Wallet prompt 2: a message, with the key, its limits and expiry shown beside it in the app | A key is made in the browser, `nonces(owner)` is read, the message is signed with `personal_sign`, the relay sends `createAccountWithAgentBySig` and mints 10,000 practice tUSDC into the account |
| 4. **Up** (or Down) on a market tile | The market's sheet: amount 50 and the lowest leverage preset (2x on most markets) for a first trade, the most you can lose shown, "Stop at half" on | Nothing is sent yet |
| 5. **Up with 50.00 at 2x** | No prompt | The browser key places a keeper-filled order from the trading account |

The e2e step `signtotrade` (`frontend/e2e/steps/sign-to-trade.mjs`) runs exactly this from a fresh address holding
no gas, with the wallet reporting Ethereum mainnet, and checks that the position fills on chain, that the wallet saw
one `eth_requestAccounts` and one `personal_sign` and never `eth_sendTransaction`, `wallet_switchEthereumChain` or
`wallet_addEthereumChain`, and that the page received five clicks.

Other ways in:

- **No wallet, practice only.** "Try it without a wallet" (shown only while the relay is healthy) makes a practice
  owner key in the browser, kept the way the trading key is (`localStorage`, `dp:practice-owners:v1`), and signs the
  set-up with it inside the page. Three clicks (Try it without a wallet, Up, the trade) and no prompt. The screen
  says it is a practice account owned by a key in this browser. Connecting a wallet later starts that wallet's own
  account; nothing moves over.
- **Passkey wallet.** The embedded wallet signs the same message after its own in-app approval, which lists the
  key, its limits and expiry (one approval, no gas either).
- **The Instant trading sheet** (Advanced, or "Trade without a wallet pop-up" in Simple) uses the signature too,
  with the limits chosen there; renewing a key is another signature for the same key.
- **A wallet that signed in another way** (the header's Connect, or "Sign in to trade" on a market) and has no
  trading account yet. Wherever the app offers practice money (the trade sheet, Simple's opening section, the Funds
  sheet), it offers "Sign once for 10,000 practice tUSDC" instead of minting to the wallet: the same signature and
  relay, so an empty wallet needs neither gas nor the faucet, and nothing goes through the wallet's RPC. Minting to
  the wallet stays in the Funds sheet as the smaller option ("needs gas"). The e2e step checks it from a wallet with
  no gas that signs in from a market's sheet.
- **No healthy relay.** The app keeps the one-transaction set-up: the sign-in sheet asks for gas, links Circle's
  faucet and watches for it to arrive, then "Turn on instant trading" is one wallet confirmation (on Arc).

## The message

The owner signs, with `personal_sign` (EIP-191), the text the factory builds: `AgentAccountFactory.setupMessage`,
which the app and the SDK build with `agentSetupMessage` (`frontend/src/lib/agent-setup.ts`, `sdk/src/agent-setup.ts`,
both tested against `contracts/test/fixtures/agent-setup-vectors.json`, which the contract generates). The contract
and those helpers are the only places its words live; the relay reads the message from the factory with `eth_call`,
and nothing else here repeats it.

What makes it binding is the set-up hash it carries, `setupHash`: keccak256 of the ABI encoding of

```
keccak256("DryPowderAgentSetup(uint256 chainId,address factory,address owner,address agent,uint64 expiry,uint16 maxLeverage,uint128 maxMargin,uint256 nonce,uint256 deadline)"),
chainId, factory, owner, agent, expiry, maxLeverage, maxMargin, nonce, deadline
```

so a signature binds the chain (Arc, whatever network the wallet is on), the factory, the owner, the key, every limit,
the owner's nonce on the factory (`nonces(owner)`, so a signature works once) and a deadline (the app uses 10
minutes; the relay accepts at most 15). A personal message, not EIP-712 typed data, because wallets sign typed data
only for the chain they are on, which would mean a network switch.

The factory checks the deadline (`SignatureExpired`), then the signature at the current nonce (`InvalidSignature`,
also what a replay gets): ECDSA first (v must be 27 or 28), then ERC-1271 for an owner with code. It then uses the
nonce, creates the account if there is none, approves the key under the policy (`InvalidPolicy`, `ZeroAddress`) and
forwards `msg.value` to the key as gas (`GasTopUpFailed`).

## What the key can and cannot do

The key trades the owner's `AgentAccount` within its policy, enforced on chain: until `expiry`, at most
`maxLeverage`, at most `maxMargin` per open, order or margin added. The app's set-up: 7 days, 5000x (the top Turbo band), 10,000 per
order (the Instant trading sheet lets the trader pick others).

- **Can**: open, add to, close and cash out positions, place, expire and cancel orders, set take-profit and
  stop-loss, add or take out margin within its leverage cap, claim payouts into the account.
- **Cannot**: withdraw or move tokens out of the account (only the owner can), set the account's referrer, approve
  other keys, act after its expiry or after the owner revokes it.
- **Still possible within the limits**: losing the account's money by trading, building a position larger than one
  call's margin cap over several calls, and earning the execution fee on the account's own triggered orders.

The key lives in the browser's storage: clearing site data forgets it (the account and its funds stay; the owner can
withdraw with the wallet, or set up a new key).

## The relay

`keeper/src/setup-relay.mjs`: a Web-standard handler (`Request` to `Response`) with the chain passed in, the same
code on the keeper's port and in `ops/setup-relay` (Worker and Node).

| Request | Answer |
| --- | --- |
| `POST /setup` `{ owner, agent, expiry, maxLeverage, maxMargin, deadline, signature }` | `{ ok: true, owner, agent, account, txHash, agentGas, practice }`; `alreadyDone: true` when the set-up had landed already |
| `GET /setup/health` | `{ ok, chainId, factory, relayer, balance, agentGas, practiceDollars, limits }` |
| `OPTIONS` | CORS preflight: the app's origin only |

In order, before any gas:

1. **Shape**: JSON under 2 KB; addresses; integers that fit their types; a 65-byte signature (v 0/1 is taken as
   27/28; a high s is folded into the low half).
2. **Windows**: the deadline neither past nor more than 15 minutes ahead; the expiry in the future and at most 31
   days ahead; leverage from 1 to the largest maximum any listed market has (read from `EngineLens.getMarkets`);
   margin above 0; the key is not the wallet.
3. **Limits**: 5 set-ups an hour per client IP, 3 a day per wallet (only sends count), and a gas budget, by default
   2 native USDC an hour and 20 a day (fees plus the gas given to keys). Each refusal is a 429 with `Retry-After`.
   The client IP is the socket's peer; behind `TRUST_PROXY` proxies that append to `X-Forwarded-For`, the entry
   that many from the right (what the client writes to the left of it counts for nothing). Only the Worker reads
   `CF-Connecting-IP`, which Cloudflare sets there. An IPv6 address counts by its /64.
4. **Signer**: reads `nonces(owner)` and the factory's `setupMessage` for these parameters at that nonce, and
   recovers the signer off-chain; a mismatch is a 401. A signature that matches one of the three nonces before is
   the front-run case below. A contract owner is left to the factory's ERC-1271 check in the simulation.
5. **Simulation**: `eth_call` and `eth_estimateGas` of `createAccountWithAgentBySig` from the relayer with
   `msg.value = AGENT_GAS`; the factory's errors come back as codes (`signature-expired`, `invalid-signature`,
   `invalid-policy`, `agent-refused-gas`, `relayer-empty`, …).

Then it sends, from its own key, through one queue (the relayer's nonces never race), at
max(2 x base fee + 1 gwei, 20 gwei) (Arc drops transactions priced under 20 gwei), and waits for the receipt. On a
practice deployment it then mints `PRACTICE_DOLLARS` (10,000) of the test collateral into the account, once per
owner, unless the account holds that much already. `AGENT_GAS` defaults to 0.03 native USDC on practice (0 is
allowed): enough for the first order on Arc (below) and little more, because the keeper's gas sponsor (`keeper/src/sponsor.mjs`, on by default on Arc Testnet) tops up
any approved key whose account holds collateral, and a practice account holds the 10,000 practice dollars from its
first block. The sponsor looks every 30 seconds and sends 0.25 to a key under 0.05; until then the app's chip reads
"Instant: low gas" (the app calls a key under 0.05 low). The sponsor's own caps, `SPONSOR_DAILY_USDC` (25 a day) and
`SPONSOR_PER_KEY_DAILY_USDC` (1 a key a day), also live in memory, reset with every keeper run and are shared with
every instant-trading key: past 100 top-ups in a run, a new key keeps the 0.03 it starts with (one or two orders).

**Front-run and retries.** If `nonces(owner)` has moved past the signed nonce (someone relayed it first, or the
answer to a first try was lost) and the key is approved, the answer is a success, and the relay still tops the key's
gas up to `AGENT_GAS` and mints the practice dollars if they are missing. A used signature whose key is no longer
approved is a 409. Two identical requests at once are sent once.

**Logs** carry owners, accounts and transaction hashes, never a signature. Limits, the budget and "minted" live in
memory and reset on a restart. Inside the keeper on GitHub Actions that is every keeper run, one every 5 h 40 min,
about 4 a day: the per-hour and per-day budgets, the 3 a day per wallet and "practice dollars once per owner" all
count per run, so a whole day can see about four times the daily budget (about 80 native USDC with the defaults).
The full list of codes and settings is in [`ops/setup-relay/README.md`](../ops/setup-relay/README.md).

**Measured** (relayed through this code on anvil): a set-up that creates the account 1,767,445 gas, one for an
existing account 121,723, the practice mint 68,101. At Arc's 20 gwei floor a new trader costs the relay about 0.037
USDC of fees plus the 0.03 given to the key. The Simple trade's first order (a keeper order with a stop, from the
trading account) estimates 374,205 gas; with the app's headroom its limit is 517,756, which at the 41 gwei the app
bids on Arc (twice the 20 gwei base fee, plus a tip) the key must be able to cover: about 0.021. The 0.03 default
covers it with room to spare, so the first trade never waits for the sponsor's first top-up (within about 30 seconds
of the set-up); below about 0.022 it would be refused with "Not enough native USDC to cover network fees". The e2e
does not see the difference: on anvil the app bids 25 gwei, about 0.013 for the order.

## How the app finds it

`setupRelayUrl` in the deployment file (copied to `config.json` by `frontend/scripts/config-from-deployment.mjs`),
`config.json` itself, or `SETUP_RELAY_URL` for the server build; never the page's URL. Without one, on Arc Testnet,
the app reads `relayUrl` from the hosted keeper's `status/keeper.json`. Either way it calls `/setup/health` with a
3-second timeout and uses the relay only if it reports itself healthy for the app's own chain id and agent factory;
otherwise the one-transaction set-up stays. The app shows its own words for every refusal, never the relay's text.

## Hosting

**Testnet, inside the keeper.** The keeper serves `/setup` on its `PORT` (`SETUP_RELAY=1`; on by default for a
practice deployment, off in executor mode). Its relayer key is `role("relayer")`, derived from `DEPLOYER_KEY` like
the publisher and keeper keys (`keeper/scripts/forge-deployment.mjs roles` prints `RELAYER_ADDRESS`; the deployment
file records it as `relayer`), or `RELAYER_KEY`. The keeper tops it up from the deployer when it falls under
`MIN_GAS_USDC`, the way it tops up its own keys.

From GitHub Actions, `.github/scripts/keeper-tunnel.sh` gives it a public URL: it downloads cloudflared 2026.10.0,
checks its pinned sha256, runs a Cloudflare quick tunnel (`cloudflared tunnel --no-autoupdate --url
http://127.0.0.1:$PORT`, no account) and restarts it if it dies. The tunnel's `https://….trycloudflare.com` URL goes
to `SETUP_RELAY_URL_FILE`, the keeper reports it as `relayUrl` in `/health`, and `keeper-status.sh` publishes that to
`status/keeper.json` every 5 minutes. The repository variable `KEEPER_RELAY_TUNNEL=false` turns it off. The keeper
runs with `TRUST_PROXY=1`: its port is reachable only through the tunnel, and the last `X-Forwarded-For` entry is the
address that reached Cloudflare.

This is a testnet convenience, not a service: GitHub's terms for Actions frown on using runners to host services,
the URL changes with every keeper run (every 5 h 40 min), and after a handover the app sees the new URL only with the
next status push (a minute or a few; until then it falls back to the one-transaction set-up).

**Production: a real host.** `ops/setup-relay` runs the same handler as a Cloudflare Worker (`worker.mjs`) or a Node
server (`server.mjs`), with the relayer key as a host secret, behind TLS, named in the deployment file as
`setupRelayUrl`. On a live deployment (collateral that is not test collateral) practice minting is off and
`AGENT_GAS` defaults to 0: the keeper's gas sponsor funds a key once its account holds collateral.

## Phishing

The message itself spells out what it approves, above the hash that binds it: the key's address, its leverage cap,
its margin cap per order and its expiry (to the UTC minute), and that it can never withdraw. The factory rebuilds
those words from the call, so they cannot disagree with what is approved (the security review's Medium finding).
Example:

```
Dry Powder
Let this trading key trade for you. It can never withdraw.

Key: 0xc68aad2a509e650e735a7f78fcbb20d3dd9113ee
Up to 50x and 500 USDC an order
Until 2025-10-16 08:53 UTC

Approval 0xe6d8a33db78830853b4406b951a60ae58e71ccec5d691081a0d15e831e0d4287
```

The app also shows, beside the request, the same values and the last characters of the hash, to match against the
wallet's prompt; the passkey wallet's approval step lists them for a set-up this page prepared. Only the hash binds
the owner, nonce, deadline, chain and factory, and the text is not bound to the app's domain: a look-alike page can
still ask for a signature over its own key, which an owner notices only by comparing the key with the one the app
shows.

What a phished signature could do: approve an attacker's key on the trader's own account, within the signed limits,
until its expiry. That key cannot withdraw, but it can lose the account's money by trading. Sign a set-up only on the
app's own site, check the limits beside the request, and revoke unknown keys (Instant trading, Revoke key). Nothing
the relay sees changes this: it cannot alter a signed set-up, only send it or not.

## What changes on mainnet

- **No practice money and real gas.** The relay mints nothing, and every set-up costs real USDC. Budget the relayer,
  watch its balance (`/setup/health`), and decide who pays: the relay alone (`AGENT_GAS` 0, the sponsor funds keys
  that hold collateral) or keys funded at set-up.
- **A real host, not a tunnel**, with TLS, monitoring and the relayer key in a secret store; `setupRelayUrl` in the
  deployment file (the `keeper.json` fallback is Arc Testnet only).
- **Abuse.** Per-IP limits in memory are per process or per Worker isolate. Shared counters (a Workers rate-limit
  binding, Durable Objects or Redis) and perhaps a challenge before relaying, since each set-up costs real money.
- **The message binds Arc mainnet's chain id and the mainnet factory**: testnet signatures are useless there, and the
  app must point at the mainnet deployment's factory.
- **Smart wallets.** The relay accepts 65-byte signatures only; contract wallets whose ERC-1271 signatures are longer
  (passkey smart accounts) need that limit lifted, the factory already checks them.
- **Trust in the factory.** Accounts trust the factory that deployed them to approve keys only as the owner signed;
  only the venue's factory (`agentFactory` in the deployment file) should ever be named.
