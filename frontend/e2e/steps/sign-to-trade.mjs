// Sign to trade (docs/sign-to-trade.md) against the local chain, with the keeper and its set-up relay:
//   1. MetaMask on another network, from a fresh address with no gas: land, Start practicing, connect, sign once,
//      Up on a market, trade. Five clicks, two wallet prompts (connect, one signature), no transaction from the
//      wallet, no network switch, and the position fills on chain.
//   2. No wallet: Try it without a wallet, Up, trade. Three clicks, no prompt.
//   3. The relay down: today's one-transaction set-up, with the faucet guidance, and no signature asked for.
// The relay is the keeper's (with-keeper.sh starts it with SETUP_RELAY=1 on RELAY_PORT and passes SETUP_RELAY_URL);
// with no relay running, the step starts the same handler in-process (ops/setup-relay/server.mjs) with a throwaway
// relayer it funds. Only this step's pages are told about it: config.json is extended for their browser context.
import { createServer } from "node:net";
import { keccak256, toHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { walletScript } from "../browser.mjs";
import { RPC_URL, walletClient } from "../lib.mjs";

export const section = "signtotrade";

/** Requests that open a wallet window. */
const PROMPTS = new Set(["eth_requestAccounts", "wallet_requestPermissions", "personal_sign", "eth_sign", "eth_signTypedData_v4", "eth_sendTransaction", "wallet_sendCalls", "wallet_switchEthereumChain", "wallet_addEthereumChain", "wallet_watchAsset"]);

const freePort = () =>
  new Promise((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

/** Counts the clicks the page receives (trusted ones: real input), across navigations in the tab. */
const COUNT_CLICKS = `window.addEventListener("click", (e) => { if (e.isTrusted) sessionStorage.setItem("__dpClicks", String(Number(sessionStorage.getItem("__dpClicks") || 0) + 1)); }, true);`;

export default async function signToTrade({ step, read, addresses, browser, pub, sleep, log, WEB_URL, DEPLOYER }) {
  const btc = addresses.markets.find((m) => m.symbol === "BTC-USD").marketId;
  const eth = addresses.markets.find((m) => m.symbol === "ETH-USD").marketId;
  const healthy = async (url) => {
    try {
      const health = await (await fetch(`${url}/setup/health`, { signal: AbortSignal.timeout(3_000) })).json();
      return health.ok === true && String(health.factory).toLowerCase() === addresses.agentFactory.toLowerCase() ? health : null;
    } catch {
      return null;
    }
  };

  // The keeper's relay, else one of our own.
  let relayUrl = process.env.SETUP_RELAY_URL || `http://127.0.0.1:${process.env.RELAY_PORT ?? 8646}`;
  let own = null;
  let relayHealth = await healthy(relayUrl);
  if (!relayHealth) {
    const { startServer } = await import("../../../ops/setup-relay/server.mjs");
    const key = keccak256(toHex(`dry-powder e2e in-process relayer ${Date.now()}`));
    const relayer = privateKeyToAccount(key).address;
    await pub.waitForTransactionReceipt({ hash: await walletClient(DEPLOYER).sendTransaction({ to: relayer, value: 5n * 10n ** 18n }) });
    const env = { RPC_URL, CHAIN_ID: "31337", AGENT_FACTORY_ADDRESS: addresses.agentFactory, USDC_ADDRESS: addresses.usdc, ENGINE_LENS_ADDRESS: addresses.lens, COLLATERAL: "test", RELAYER_KEY: key, DEV: "1", MIN_FEE_GWEI: "2" };
    own = startServer({ env, port: 0, host: "127.0.0.1", deps: { log: (...a) => log("relay", a.slice(1).join(" ")) } });
    await new Promise((r) => own.once("listening", r));
    relayUrl = `http://127.0.0.1:${own.address().port}`;
    relayHealth = await healthy(relayUrl);
    log("e2e", `no keeper relay answered; started one in-process at ${relayUrl} (relayer ${relayer})`);
  }

  /** A browser context whose config.json names `url` as the set-up relay, and that counts clicks. */
  const contextFor = async (url, { viewport = { width: 1280, height: 860 } } = {}) => {
    const context = await browser.newContext({ viewport });
    await context.route("**/config.json", async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...(await response.json()), setupRelayUrl: url } });
    });
    await context.addInitScript(COUNT_CLICKS);
    return context;
  };
  /** A wallet that records every request; `owner` signs personal_sign when given. */
  const wallet = async (context, owner, { chainId, address = owner?.address } = {}) => {
    const calls = [];
    await context.exposeBinding("__dpWalletCall", (_source, method) => void calls.push(method));
    if (owner) await context.exposeBinding("__dpWalletSign", (_source, raw) => owner.signMessage({ message: { raw } }));
    await context.addInitScript(walletScript(address, RPC_URL, { chainId, signer: Boolean(owner), record: true, permissions: false }));
    return calls;
  };
  const prompts = (calls) => calls.filter((m) => PROMPTS.has(m));
  /** A test id inside Simple's opening section, where a new visitor lands (there is no chooser). */
  const inHero = (p, id) => p.getByTestId("practice-start-hero").getByTestId(id);
  const count = (calls, method) => calls.filter((m) => m === method).length;
  const until = async (what, fn, timeout = 45_000) => {
    const end = Date.now() + timeout;
    for (;;) {
      const value = await fn();
      if (value) return value;
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
      await sleep(400);
    }
  };
  const enabled = (p, id, timeout = 30_000) => p.waitForFunction((tid) => document.querySelector(`[data-testid="${tid}"]`)?.disabled === false, id, { timeout });
  const fresh = (label) => privateKeyToAccount(keccak256(toHex(`dry-powder e2e sign-to-trade ${label} ${Date.now()}`)));
  const accountOf = (owner) => read(addresses.agentFactory, "AgentAccountFactory", "accountOf", [owner]);
  const usdc = (who) => read(addresses.usdc, "TestUSDC", "balanceOf", [who]);
  const position = (trader, market) => read(addresses.engine, "PerpEngine", "getPosition", [trader, market]);

  await step("sign to trade: MetaMask on another network with no gas, from landing to a filled trade in 5 clicks and 2 prompts", async () => {
    if (!relayHealth) throw new Error(`no set-up relay at ${relayUrl}`);
    const owner = fresh("metamask");
    if ((await pub.getBalance({ address: owner.address })) !== 0n) throw new Error("the fresh address holds gas");
    const context = await contextFor(relayUrl);
    // The wallet says it is on Ethereum mainnet: anything that needs Arc would have to ask for a switch.
    const calls = await wallet(context, owner, { chainId: "0x1" });
    const p = await context.newPage();
    const clicks = [];
    const click = async (target, label) => {
      clicks.push(label);
      await (typeof target === "string" ? p.getByTestId(target) : target).click();
    };
    try {
      await p.goto(`${WEB_URL}/`);
      await p.getByTestId("practice-start-hero").waitFor({ timeout: 20_000 });
      // The relay answered (the no-wallet way in only shows then): the connect will not ask for Arc.
      await inHero(p, "practice-no-wallet").waitFor({ timeout: 15_000 });
      if ((await p.getByTestId("practice-start").count()) !== 1) throw new Error("more than one Start practicing on screen");
      await click(inHero(p, "practice-start"), "Start practicing");
      await p.getByTestId("sign-in-sheet").waitFor({ timeout: 5_000 });
      await click("connect-browser-wallet", "Connect wallet");
      await enabled(p, "signin-sign", 15_000);
      const limits = (await p.getByTestId("sign-limits").innerText()).replace(/\s+/g, " ");
      for (const expect of [/5,000x/, /10,000 tUSDC margin per order/, /7 days/, /never withdraw/i, /10,000 practice tUSDC/]) {
        if (!expect.test(limits)) throw new Error(`the limits beside the request do not say ${expect}: ${limits}`);
      }
      if ((await p.getByRole("link", { name: /faucet/i }).count()) > 0) throw new Error("faucet guidance shown on the gas-free path");
      if ((await p.getByTestId("signin-by-transaction").count()) !== 1) throw new Error("no way to the one-transaction set-up from the signature view");
      await click("signin-sign", "Sign once");
      await p.getByTestId("sign-in-sheet").waitFor({ state: "detached", timeout: 60_000 });
      const account = await until("the trading account", async () => {
        const a = await accountOf(owner.address);
        return /^0x0{40}$/i.test(a) ? null : a;
      });
      const funded = await until("10,000 practice tUSDC in the account", async () => ((await usdc(account)) >= 10_000_000_000n ? await usdc(account) : null));

      await click("simple-tile-up-BTC-USD", "Up on Bitcoin");
      const sheet = p.getByTestId("simple-trade");
      await sheet.waitFor({ timeout: 5_000 });
      if ((await p.getByTestId("simple-up").getAttribute("aria-pressed")) !== "true") throw new Error("Up is not chosen");
      // A first trade starts at the lowest preset (2x), with the stop-loss on at −50%.
      if ((await p.getByTestId("simple-lev-2").getAttribute("aria-pressed")) !== "true") throw new Error("2x is not preset for a first trade");
      if (!(await p.getByTestId("simple-protect").isChecked())) throw new Error("the stop is not on by default");
      const worst = (await p.getByTestId("simple-max-loss").innerText()).trim();
      const most = Number(worst.replace(/[^0-9.]/g, ""));
      if (!/tUSDC$/.test(worst) || !(most > 50 && most < 55)) throw new Error(`the worst case shows ${worst}, expected the 50 put in plus fees`);
      await enabled(p, "simple-place");
      await click("simple-place", "Trade");
      const pos = await until("the position to fill on chain", async () => {
        const x = await position(account, btc);
        return x.size > 0n ? x : null;
      });
      if (pos.margin !== 50_000_000n || pos.size !== 100_000_000n) throw new Error(`position is ${pos.margin}/${pos.size}, expected 50 margin at 2x`);
      if (pos.slOrderId === 0n) throw new Error("the stop at half was not attached");
      await p.getByTestId("simple-position-BTC-USD").waitFor({ timeout: 20_000 });

      const asked = prompts(calls);
      if (count(calls, "eth_requestAccounts") !== 1) throw new Error(`eth_requestAccounts ${count(calls, "eth_requestAccounts")} times: ${calls.join(", ")}`);
      if (count(calls, "personal_sign") !== 1) throw new Error(`personal_sign ${count(calls, "personal_sign")} times: ${calls.join(", ")}`);
      for (const never of ["eth_sendTransaction", "wallet_switchEthereumChain", "wallet_addEthereumChain"]) {
        if (calls.includes(never)) throw new Error(`the wallet was asked for ${never}`);
      }
      if (asked.length !== 2) throw new Error(`${asked.length} prompts: ${asked.join(", ")}`);
      if ((await pub.getBalance({ address: owner.address })) !== 0n || (await pub.getTransactionCount({ address: owner.address })) !== 0) {
        throw new Error("the wallet paid gas or sent a transaction");
      }
      const pageClicks = Number(await p.evaluate(() => sessionStorage.getItem("__dpClicks")));
      if (clicks.length !== 5 || pageClicks !== 5) throw new Error(`${clicks.length} clicks scripted, ${pageClicks} received: ${clicks.join(" > ")}`);
      return `${clicks.join(" > ")}: ${pageClicks} clicks; prompts ${asked.join(" + ")}; account ${account.slice(0, 10)}… with ${Number(funded) / 1e6} tUSDC; BTC up 50 at 2x filled with its stop; wallet calls ${[...new Set(calls)].join(", ")}`;
    } finally {
      await context.close();
    }
  });

  await step("sign to trade: no wallet, from landing to a filled practice trade in 3 clicks and no prompt", async () => {
    if (!relayHealth) throw new Error(`no set-up relay at ${relayUrl}`);
    const context = await contextFor(relayUrl, { viewport: { width: 390, height: 844 } });
    // A wallet is installed but never used: any prompt would show up here.
    const calls = await wallet(context, null, { address: fresh("bystander").address });
    const p = await context.newPage();
    const clicks = [];
    const click = async (target, label) => {
      clicks.push(label);
      await (typeof target === "string" ? p.getByTestId(target) : target).click();
    };
    try {
      await p.goto(`${WEB_URL}/`);
      await p.getByTestId("practice-start-hero").waitFor({ timeout: 20_000 });
      await inHero(p, "practice-no-wallet").waitFor({ timeout: 15_000 });
      await click(inHero(p, "practice-no-wallet"), "Try it without a wallet");
      // Set up: the opening section now names the practice key.
      await p.getByTestId("practice-key-label").waitFor({ timeout: 60_000 });
      const stored = await p.evaluate(() => JSON.parse(localStorage.getItem("dp:practice-owners:v1") ?? "[]"));
      if (stored.length !== 1) throw new Error(`expected one practice owner key in this browser, found ${stored.length}`);
      const owner = stored[0].address;
      const account = await accountOf(owner);
      if (/^0x0{40}$/i.test(account)) throw new Error("no trading account for the practice key");
      const onChainOwner = await read(account, "AgentAccount", "owner");
      if (onChainOwner.toLowerCase() !== owner.toLowerCase()) throw new Error("the account's owner is not the practice key");
      await until("10,000 practice tUSDC in the account", async () => (await usdc(account)) >= 10_000_000_000n);

      await click("simple-tile-up-ETH-USD", "Up on Ether");
      await p.getByTestId("simple-trade").waitFor({ timeout: 5_000 });
      await enabled(p, "simple-place");
      await click("simple-place", "Trade");
      const pos = await until("the position to fill on chain", async () => {
        const x = await position(account, eth);
        return x.size > 0n ? x : null;
      });
      const asked = prompts(calls);
      if (asked.length !== 0) throw new Error(`the wallet was asked: ${asked.join(", ")}`);
      const pageClicks = Number(await p.evaluate(() => sessionStorage.getItem("__dpClicks")));
      if (clicks.length !== 3 || pageClicks !== 3) throw new Error(`${clicks.length} clicks scripted, ${pageClicks} received`);
      return `${clicks.join(" > ")}: ${pageClicks} clicks, no prompt; practice key ${owner.slice(0, 10)}… owns ${account.slice(0, 10)}…; ETH up ${Number(pos.margin) / 1e6} at ${pos.size / pos.margin}x filled`;
    } finally {
      await context.close();
    }
  });

  await step("sign to trade: a wallet that signed in straight from the trade sheet, with no gas, gets practice money with one signature and trades", async () => {
    if (!relayHealth) throw new Error(`no set-up relay at ${relayUrl}`);
    const owner = fresh("direct");
    const context = await contextFor(relayUrl);
    const calls = await wallet(context, owner, { chainId: "0x7a69" });
    const p = await context.newPage();
    try {
      await p.goto(`${WEB_URL}/simple/?m=BTC-USD`);
      await p.getByTestId("simple-trade").waitFor({ timeout: 20_000 });
      await p.getByTestId("simple-up").click();
      // "Sign in to trade" connects the browser wallet directly, without the sign-in sheet.
      await p.getByTestId("simple-sign-in").click();
      const get = p.getByTestId("simple-get-practice");
      await p.waitForFunction(() => /Sign once for 10,000 practice tUSDC/.test(document.querySelector('[data-testid="simple-get-practice"]')?.textContent ?? ""), null, { timeout: 15_000 });
      if ((await p.getByTestId("simple-wait-gas").count()) > 0) throw new Error("an empty wallet is told to wait for gas although one signature does");
      if ((await p.getByTestId("simple-trade").getByRole("link", { name: /faucet/i }).count()) > 0) throw new Error("faucet guidance shown on the gas-free path");
      await get.click();
      const account = await until("the trading account", async () => {
        const a = await accountOf(owner.address);
        return /^0x0{40}$/i.test(a) ? null : a;
      });
      await until("10,000 practice tUSDC in the account", async () => (await usdc(account)) >= 10_000_000_000n);
      await enabled(p, "simple-place", 45_000);
      await p.getByTestId("simple-place").click();
      const pos = await until("the position to fill on chain", async () => {
        const x = await position(account, btc);
        return x.size > 0n ? x : null;
      });
      if (count(calls, "personal_sign") !== 1) throw new Error(`personal_sign ${count(calls, "personal_sign")} times: ${calls.join(", ")}`);
      if (calls.includes("eth_sendTransaction")) throw new Error("the wallet was asked to send a transaction");
      if ((await pub.getBalance({ address: owner.address })) !== 0n || (await pub.getTransactionCount({ address: owner.address })) !== 0) {
        throw new Error("the wallet paid gas or sent a transaction");
      }
      return `direct sign-in, then one signature: account ${account.slice(0, 10)}… with 10,000 tUSDC; BTC up ${Number(pos.margin) / 1e6} filled; prompts ${prompts(calls).join(" + ")}`;
    } finally {
      await context.close();
    }
  });

  await step("sign to trade: with the relay down, the one-transaction set-up with the faucet guidance, and no signature", async () => {
    const down = `http://127.0.0.1:${await freePort()}`;
    const owner = fresh("fallback");
    const context = await contextFor(down);
    const calls = await wallet(context, owner, { chainId: "0x7a69" });
    const p = await context.newPage();
    try {
      await p.goto(`${WEB_URL}/`);
      await p.getByTestId("practice-start-hero").waitFor({ timeout: 20_000 });
      await inHero(p, "practice-start").waitFor({ timeout: 10_000 });
      await sleep(3_500);
      if ((await p.getByTestId("practice-no-wallet").count()) > 0) throw new Error("the no-wallet way in is offered with the relay down");
      await inHero(p, "practice-start").click();
      await p.getByTestId("connect-browser-wallet").click();
      await p.getByTestId("gas-waiting").waitFor({ timeout: 15_000 });
      const faucet = p.getByTestId("sign-in-sheet").getByRole("link", { name: /faucet/i }).first();
      if (!/faucet\.circle\.com/.test((await faucet.getAttribute("href")) ?? "")) throw new Error("no link to the faucet");
      if (!(await p.getByTestId("signin-instant").isDisabled())) throw new Error("the one-transaction set-up should wait for gas");
      if ((await p.getByTestId("signin-sign").count()) > 0) throw new Error("the signature path is offered with the relay down");
      if (calls.includes("personal_sign")) throw new Error("a signature was asked for");
      return `relay at ${down} down: faucet guidance and "Waiting for gas"; wallet calls ${[...new Set(prompts(calls))].join(", ")}`;
    } finally {
      await context.close();
    }
  });

  own?.close();
}
