// Card payments on a test deployment: the funds sheet's Card tab is the practice version. A new trader (a fresh
// address with gas and nothing else) finds it from the Add tab, sees it asks for no card or personal details, adds
// practice dollars to the wallet, then, with instant trading on, into the trading account with no wallet prompt.
// Each time the balance on chain must rise by exactly the amount and the tab must say so. Then the amount limits,
// and the tab at phone width.
//
// Then the live version, with only the provider faked: the page's config made live, the real session server
// (ops/onramp-session/server.mjs) against a fake Transak API, Transak's window replaced by a stand-in page at its
// real address, and USDC "delivered" by minting a test token installed at Arc's USDC address.
import { fileURLToPath } from "node:url";
import { parseEther } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { startServer } from "../../../ops/onramp-session/server.mjs";
import { walletScript } from "../browser.mjs";
import { walletClient } from "../lib.mjs";

const ARC_USDC = "0x3600000000000000000000000000000000000000";
/** Stands in for Transak's window: says it opened, and posts Transak's success event when "Pay" is pressed. */
const FAKE_WINDOW = `<!doctype html><meta charset="utf-8"><title>Stand-in payment window</title>
<body style="font:14px system-ui;padding:16px"><p>Stand-in for the provider's window (end-to-end test).</p>
<button id="pay">Pay</button>
<script>
  parent.postMessage({ event_id: "TRANSAK_WIDGET_OPEN", data: {} }, "*");
  document.getElementById("pay").onclick = () => parent.postMessage({ event_id: "TRANSAK_ORDER_SUCCESSFUL", data: { status: "PROCESSING" } }, "*");
</script></body>`;

export const section = "card";

const SHOTS = fileURLToPath(new URL("../out/shots/", import.meta.url));
const USDC = 1_000_000n;

export default async function card({ step, read, addresses, browser, pub, DEPLOYER, WEB_URL, artifact, sleep, log }) {
  // Nobody has used this address: anvil signs for it (impersonation), and it gets gas only, like a new trader.
  const who = privateKeyToAccount(generatePrivateKey()).address;
  await pub.request({ method: "anvil_impersonateAccount", params: [who] });
  await pub.waitForTransactionReceipt({ hash: await walletClient(DEPLOYER).sendTransaction({ to: who, value: parseEther("5") }) });

  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await context.addInitScript(walletScript(who));
  const page = await context.newPage();
  const problems = [];
  page.on("pageerror", (e) => problems.push(`pageerror: ${e.message.slice(0, 300)}`));
  const t = (id) => page.getByTestId(id);
  const state = { account: null };
  const usdc = (address) => read(addresses.usdc, "TestUSDC", "balanceOf", [address]);
  const snap = async (p, name) => {
    await p.waitForTimeout(300); // after the sheet's fade
    await p.screenshot({ path: `${SHOTS}${name}.png` });
  };
  // The shared step helper reports the main page's alerts; these steps report this page's.
  const check = (name, fn) =>
    step(name, async () => {
      try {
        return await fn();
      } catch (error) {
        const said = await page
          .locator('[role="alert"]')
          .allInnerTexts()
          .then((texts) => texts.map((x) => x.trim()).filter(Boolean).join(" / "))
          .catch(() => "");
        await snap(page, `card-fail-${name.slice(0, 32).replace(/[^a-z0-9]+/gi, "-")}`).catch(() => {});
        throw new Error(`${String(error?.message ?? error).split("\n")[0]}${said ? ` | card page: ${said.slice(0, 300)}` : ""}`);
      }
    });
  const openFundsFromMenu = async () => {
    await page.getByRole("button", { name: /0x[0-9a-fA-F]{4}…/ }).first().click();
    await t("wallet-menu-funds").click();
    await t("funds-sheet").waitFor({ timeout: 5_000 });
  };
  /** Counts what the wallet is asked to send from now on. */
  const countWalletSends = () =>
    page.evaluate(() => {
      const eth = window.ethereum;
      if (!eth.__counting) {
        const original = eth.request.bind(eth);
        eth.__counting = true;
        eth.request = (args) => {
          if (args.method === "eth_sendTransaction") window.__walletSends += 1;
          return original(args);
        };
      }
      window.__walletSends = 0;
    });

  try {
    await check("card: a new trader finds the practice deposit from the Add tab; it asks for nothing personal", async () => {
      await page.goto(`${WEB_URL}/trade/`);
      await t("market-price").waitFor({ timeout: 20_000 });
      await page.getByRole("button", { name: "Connect wallet", exact: true }).click();
      await page.getByRole("button", { name: /0x[0-9a-fA-F]{4}…/ }).first().waitFor({ timeout: 10_000 });
      await openFundsFromMenu();
      const prompt = t("card-prompt");
      await prompt.waitFor({ timeout: 5_000 });
      if (!/practice deposit/i.test(await prompt.innerText())) throw new Error(`the Add tab's prompt reads: ${await prompt.innerText()}`);
      await t("card-prompt-open").click();
      const tab = t("card-tab");
      await tab.waitFor({ timeout: 5_000 });
      if ((await t("funds-tab-card").getAttribute("aria-selected")) !== "true") throw new Error("the Card tab is not the selected tab");
      const title = (await t("card-title").innerText()).trim();
      if (title !== "Practice deposit (simulated)") throw new Error(`the tab is titled "${title}"`);
      if (!/^In Live mode, .*card.*Apple Pay.*real USDC arrives at your address on Arc\.$/.test((await t("card-live-line").innerText()).trim())) throw new Error("no one-line explanation of Live mode");
      await t("card-practice-note").waitFor();
      // The only field is the amount: no card number, name, email, phone or address, and no payment window.
      const fields = await tab.locator("input, select, textarea").evaluateAll((els) => els.map((e) => `${e.getAttribute("aria-label")}|${e.getAttribute("autocomplete") ?? ""}|${e.getAttribute("type") ?? "text"}`));
      if (fields.length !== 1 || !fields[0].startsWith("Amount in dollars|off|")) throw new Error(`fields in the practice tab: ${fields.join(", ")}`);
      if ((await tab.locator("iframe").count()) > 0) throw new Error("the practice tab embeds a payment window");
      const fees = await tab.innerText();
      if (!/Fees\s*None/.test(fees) || !/Identity check\s*None/.test(fees)) throw new Error("the practice tab does not say there are no fees and no identity check");
      if (!/Your wallet/.test(await t("card-destination").innerText())) throw new Error(`arrives at: ${await t("card-destination").innerText()}`);
      await snap(page, "card-01-practice");
      return `${who}: titled "${title}", one field (the amount)`;
    });

    await check("card: Add practice dollars puts 250 tUSDC in the wallet; the balance rose on chain and the tab says so", async () => {
      await t("card-preset-250").click();
      if ((await t("card-amount").inputValue()) !== "250") throw new Error("the 250 preset did not set the amount");
      if ((await t("card-preset-250").getAttribute("aria-pressed")) !== "true") throw new Error("the 250 preset is not shown as chosen");
      const before = await usdc(who);
      await t("card-pay").click();
      const waiting = await t("card-progress")
        .getByText("Waiting for your payment")
        .waitFor({ timeout: 10_000 })
        .then(() => true)
        .catch(() => false);
      const arrived = t("card-arrived");
      await arrived.waitFor({ timeout: 30_000 });
      const said = (await arrived.innerText()).replace(/\s+/g, " ");
      if (!said.includes("tUSDC arrived: 250.00 on Arc")) throw new Error(`the tab says: ${said}`);
      const after = await usdc(who);
      if (after - before !== 250n * USDC) throw new Error(`the wallet's balance moved by ${after - before}, not 250 tUSDC`);
      await t("card-start-trading").waitFor();
      await snap(page, "card-02-arrived");
      return `${Number(after - before) / 1e6} tUSDC on chain${waiting ? `; "Waiting for your payment" shown first` : ""}`;
    });

    await check("card: Start trading closes the sheet; with instant trading on, practice dollars go into the trading account with no wallet prompt", async () => {
      await t("card-start-trading").click();
      await t("funds-sheet").waitFor({ state: "detached", timeout: 5_000 });
      await t("instant-chip").click();
      await t("instant-enable").click();
      await page.getByText(/Instant trading is on/).waitFor({ timeout: 60_000 });
      await page.keyboard.press("Escape");
      const account = await read(addresses.agentFactory, "AgentAccountFactory", "accountOf", [who]);
      if (/^0x0{40}$/.test(account)) throw new Error("no trading account on chain");
      state.account = account;
      await countWalletSends();
      await openFundsFromMenu();
      await t("funds-tab-card").click();
      await t("card-tab").waitFor({ timeout: 5_000 });
      await page.waitForFunction(() => /Your trading account/.test(document.querySelector('[data-testid="card-destination"]')?.textContent ?? ""), null, { timeout: 15_000 });
      await t("card-amount").fill("120.50");
      const before = await usdc(account);
      await t("card-pay").click();
      const arrived = t("card-arrived");
      await arrived.waitFor({ timeout: 30_000 });
      const said = (await arrived.innerText()).replace(/\s+/g, " ");
      if (!said.includes("tUSDC arrived: 120.50 in your trading account")) throw new Error(`the tab says: ${said}`);
      const after = await usdc(account);
      if (after - before !== 120_500_000n) throw new Error(`the trading account's balance moved by ${after - before}, not 120.50 tUSDC`);
      const sends = await page.evaluate(() => window.__walletSends);
      if (sends !== 0) throw new Error(`the wallet was asked to send ${sends} transaction(s); the trading key should mint`);
      await snap(page, "card-03-into-account");
      return `account ${account} +120.50 tUSDC, 0 wallet prompts`;
    });

    await check("card: amounts outside the limits are refused before anything is sent", async () => {
      if (!state.account) throw new Error("skipped: the previous step failed");
      await t("card-arrived").getByRole("button", { name: "Add more" }).click();
      const cases = [
        ["0.50", "The least you can add here is 1.00 practice dollars."],
        ["20000", "The most you can add at once here is 10,000.00 practice dollars."],
        ["12.345", "Enter a dollar amount, such as 250 or 99.50."],
      ];
      for (const [text, message] of cases) {
        await t("card-amount").fill(text);
        const shown = (await t("card-amount-error").innerText()).trim();
        if (shown !== message) throw new Error(`for ${text}: "${shown}"`);
        if (!(await t("card-pay").isDisabled())) throw new Error(`Add practice dollars is enabled for ${text}`);
      }
      await t("card-amount").fill("75");
      if (await t("card-pay").isDisabled()) throw new Error("a valid amount leaves the button disabled");
      await page.keyboard.press("Escape");
      await t("funds-sheet").waitFor({ state: "detached", timeout: 5_000 });
    });

    await check("card: the tab fits a phone screen", async () => {
      const phone = await browser.newContext({ viewport: { width: 360, height: 780 } });
      await phone.addInitScript(walletScript(who));
      const p = await phone.newPage();
      p.on("pageerror", (e) => problems.push(`pageerror (phone): ${e.message.slice(0, 300)}`));
      try {
        await p.goto(`${WEB_URL}/trade/`);
        await p.getByTestId("market-price").waitFor({ timeout: 20_000 });
        await p.getByRole("button", { name: "Connect wallet", exact: true }).first().click();
        await p.waitForTimeout(1_000);
        // The app's own way for any screen to open the funds sheet on a tab (components/onboarding/open-sheets.ts).
        await p.evaluate(() => window.dispatchEvent(new CustomEvent("dp:open-funds", { detail: "card" })));
        await p.getByTestId("card-tab").waitFor({ timeout: 10_000 });
        const overflow = await p.evaluate(() => {
          const sheet = document.querySelector('[data-testid="funds-sheet"]');
          const tabs = sheet?.querySelector('[role="tablist"]');
          const tall = [...(tabs?.querySelectorAll("button") ?? [])].filter((b) => b.scrollHeight > b.clientHeight + 1).map((b) => b.textContent);
          return {
            page: document.documentElement.scrollWidth - window.innerWidth,
            sheet: sheet ? sheet.scrollWidth - sheet.clientWidth : -1,
            tabs: tabs ? tabs.scrollWidth - tabs.clientWidth : -1,
            tall,
          };
        });
        await snap(p, "card-04-phone");
        if (overflow.page > 1 || overflow.sheet > 1 || overflow.tabs > 1) throw new Error(`horizontal overflow at 360px: ${JSON.stringify(overflow)}`);
        // Five tabs share the row: each label must still fit its tab (sized to their labels, not in equal fifths).
        if (overflow.tall.length > 0) throw new Error(`tab labels wrap past their tab at 360px: ${overflow.tall.join(", ")}`);
        return "no overflow at 360px; every tab label on one line";
      } finally {
        await phone.close();
      }
    });

    await check("card page raised no uncaught errors", async () => {
      const errors = [...new Set(problems)];
      if (errors.length > 0) throw new Error(errors.slice(0, 3).join(" / "));
    });
  } finally {
    await context.close();
    await pub.request({ method: "anvil_stopImpersonatingAccount", params: [who] }).catch(() => undefined);
  }

  await live({ step, browser, pub, DEPLOYER, WEB_URL, artifact, sleep, log });
}

/** The live Card tab end to end, with the provider faked (see the top of the file). */
async function live({ step, browser, pub, DEPLOYER, WEB_URL, artifact, sleep, log }) {
  const appOrigin = new URL(WEB_URL).origin;
  // A trader with nothing at all, not even gas: on Arc the USDC a card buys is the gas too.
  const who = privateKeyToAccount(generatePrivateKey()).address;
  await pub.request({ method: "anvil_impersonateAccount", params: [who] });
  const usdcAbi = artifact("TestUSDC").abi;
  await pub.request({ method: "anvil_setCode", params: [ARC_USDC, artifact("TestUSDC").deployedBytecode.object] });
  const arcUsdc = (address) => pub.readContract({ address: ARC_USDC, abi: usdcAbi, functionName: "balanceOf", args: [address] });
  const deliver = async (to, amount) => {
    const hash = await walletClient(DEPLOYER).writeContract({ address: ARC_USDC, abi: usdcAbi, functionName: "mint", args: [to, amount] });
    await pub.waitForTransactionReceipt({ hash });
  };

  // The real session server, with Transak's API faked behind it.
  const transak = [];
  const session = startServer({
    env: { ONRAMP_PROVIDER: "transak", TRANSAK_ENV: "staging", TRANSAK_API_KEY: "e2e-key", TRANSAK_API_SECRET: "e2e-secret", ALLOWED_ORIGINS: appOrigin },
    port: 0,
    deps: {
      log: (line) => log("card", `session server: ${line}`),
      fetch: async (url, init) => {
        transak.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) });
        if (String(url).endsWith("/refresh-token")) return Response.json({ data: { accessToken: "e2e-token", expiresAt: Math.floor(Date.now() / 1000) + 3_600 } });
        return Response.json({ data: { widgetUrl: `https://global-stg.transak.com/?apiKey=e2e-key&sessionId=e2e-${transak.length}` } });
      },
    },
  });
  await new Promise((resolve) => session.once("listening", resolve));
  const sessionUrl = `http://127.0.0.1:${session.address().port}/session`;

  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await context.addInitScript(walletScript(who));
  // This deployment, made live for the page, with the session server named in its config.json.
  await context.route("**/config.json", async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, json: { ...(await res.json()), collateralIsTest: false, collateralSymbol: "USDC", onrampSessionUrl: sessionUrl } });
  });
  await context.route("https://global-stg.transak.com/**", (route) => route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: FAKE_WINDOW }));
  const page = await context.newPage();
  const problems = [];
  page.on("pageerror", (e) => problems.push(`pageerror: ${e.message.slice(0, 300)}`));
  const t = (id) => page.getByTestId(id);
  const detail = () => t("card-progress").locator("p").nth(1).innerText();
  const pending = () => page.evaluate(() => JSON.parse(localStorage.getItem("dp:onramp-pending:v1") ?? "null"));
  const check = (name, fn) =>
    step(name, async () => {
      try {
        return await fn();
      } catch (error) {
        const said = await page
          .locator('[role="alert"]')
          .allInnerTexts()
          .then((texts) => texts.map((x) => x.trim()).filter(Boolean).join(" / "))
          .catch(() => "");
        await page.screenshot({ path: `${SHOTS}card-fail-live-${name.slice(0, 24).replace(/[^a-z0-9]+/gi, "-")}.png` }).catch(() => {});
        throw new Error(`${String(error?.message ?? error).split("\n")[0]}${said ? ` | card page: ${said.slice(0, 300)}` : ""}`);
      }
    });

  try {
    await check("card (live, provider faked): with no gas, the sign-in sheet offers to pay by card; the tab names Transak's fee and identity check", async () => {
      await page.goto(`${WEB_URL}/trade/`);
      await t("market-price").waitFor({ timeout: 20_000 });
      await page.getByRole("button", { name: "Connect wallet", exact: true }).click();
      await page.getByRole("button", { name: /0x[0-9a-fA-F]{4}…/ }).first().click();
      await t("wallet-menu-account").click();
      await t("gas-waiting").waitFor({ timeout: 10_000 });
      await t("signin-card").click();
      await t("sign-in-sheet").waitFor({ state: "detached", timeout: 5_000 });
      const tab = t("card-tab");
      await tab.waitFor({ timeout: 5_000 });
      if ((await tab.getAttribute("data-provider")) !== "session") throw new Error(`provider ${await tab.getAttribute("data-provider")}`);
      const title = (await t("card-title").innerText()).trim();
      if (title !== "Buy USDC with a card") throw new Error(`the tab is titled "${title}"`);
      // The fee and identity lines come from the session server's GET (which provider it uses).
      await page.waitForFunction(() => /Transak charges 3\.99% \+ \$1/.test(document.querySelector('[data-testid="card-tab"]')?.textContent ?? ""), null, { timeout: 10_000 });
      const text = await tab.innerText();
      if (!/photo ID and a selfie/.test(text) || !/never sees these details or your card/.test(text)) throw new Error("no identity-check note");
      if (!/Your address on Arc/.test(await t("card-destination").innerText())) throw new Error(`arrives at: ${await t("card-destination").innerText()}`);
      if ((await t("card-pay").innerText()).trim() !== "Pay with card or Apple Pay") throw new Error(`the button reads ${await t("card-pay").innerText()}`);
      return `${who}, no gas`;
    });

    await check("card (live, provider faked): Pay opens Transak's window in the sheet; only its own messages count; USDC arriving on Arc is shown", async () => {
      await t("card-preset-250").click();
      const before = await arcUsdc(who);
      await t("card-pay").click();
      const frame = t("card-widget");
      await frame.waitFor({ timeout: 15_000 });
      const src = await frame.getAttribute("src");
      if (!/^https:\/\/global-stg\.transak\.com\/\?apiKey=e2e-key&sessionId=e2e-\d+$/.test(src ?? "")) throw new Error(`the window is ${src}`);
      const allow = (await frame.getAttribute("allow")) ?? "";
      if (!["camera", "microphone", "payment"].every((p) => allow.includes(p))) throw new Error(`allow="${allow}"`);
      // What the server sent Transak: this address, $250, the app's domain, the buyer's IP; the secret never left it.
      const sent = transak.find((c) => c.url.endsWith("/api/v2/auth/session"));
      const params = sent?.body.widgetParams ?? {};
      if (params.walletAddress !== who || params.fiatAmount !== 250 || params.referrerDomain !== new URL(WEB_URL).hostname || sent.headers["x-user-ip"] !== "127.0.0.1") {
        throw new Error(`the session asked for ${JSON.stringify({ ...params, ip: sent?.headers["x-user-ip"] })}`);
      }
      const record = await pending();
      if (record?.address !== who || record?.amount !== "250000000") throw new Error(`the purchase in flight is not remembered: ${JSON.stringify(record)}`);
      // A message from this page pretending to be Transak is ignored.
      await page.evaluate(() => window.postMessage({ event_id: "TRANSAK_ORDER_SUCCESSFUL" }, "*"));
      await sleep(500);
      if (/Payment sent/.test(await detail())) throw new Error("a message from outside the provider's window was believed");
      await page.frameLocator('[data-testid="card-widget"]').getByRole("button", { name: "Pay" }).click();
      await page.waitForFunction(() => /Payment sent\. Watching your balance on Arc/.test(document.querySelector('[data-testid="card-progress"]')?.textContent ?? ""), null, { timeout: 10_000 });
      await page.screenshot({ path: `${SHOTS}card-05-live-window.png` });
      // Transak delivers 250 less its fee.
      await deliver(who, 239_100_000n);
      const arrived = t("card-arrived");
      await arrived.waitFor({ timeout: 20_000 });
      const said = (await arrived.innerText()).replace(/\s+/g, " ");
      if (!said.includes("USDC arrived: 239.10 on Arc")) throw new Error(`the tab says: ${said}`);
      if ((await arcUsdc(who)) - before !== 239_100_000n) throw new Error("the balance on chain did not rise by 239.10");
      if ((await pending()) !== null) throw new Error("the finished purchase is still remembered");
      if ((await frame.count()) > 0) throw new Error("the provider's window is still open after the USDC arrived");
      await page.screenshot({ path: `${SHOTS}card-06-live-arrived.png` });
      return "window at Transak's address, forged message ignored, 239.10 USDC seen on chain";
    });

    await check("card (live, provider faked): a purchase still on its way when the sheet closes is picked up again", async () => {
      await t("card-arrived").getByRole("button", { name: "Add more" }).click();
      await t("card-preset-100").click();
      await t("card-pay").click();
      await t("card-widget").waitFor({ timeout: 15_000 });
      await t("funds-sheet").locator("[data-sheet-close]").click();
      await t("funds-sheet").waitFor({ state: "detached", timeout: 5_000 });
      if ((await pending())?.amount !== "100000000") throw new Error("closing the sheet forgot the purchase in flight");
      await page.getByRole("button", { name: /0x[0-9a-fA-F]{4}…/ }).first().click();
      await t("wallet-menu-funds").click();
      await t("funds-tab-card").click();
      await page.waitForFunction(() => /Still watching for the \$100\.00 payment you started/.test(document.querySelector('[data-testid="card-progress"]')?.textContent ?? ""), null, { timeout: 10_000 });
      await deliver(who, 95_000_000n);
      const arrived = t("card-arrived");
      await arrived.waitFor({ timeout: 20_000 });
      const said = (await arrived.innerText()).replace(/\s+/g, " ");
      if (!said.includes("USDC arrived: 95.00 on Arc")) throw new Error(`the tab says: ${said}`);
      if ((await pending()) !== null) throw new Error("the finished purchase is still remembered");
      return "resumed after the sheet closed; 95.00 USDC seen";
    });

    await check("card (live) page raised no uncaught errors", async () => {
      const errors = [...new Set(problems)];
      if (errors.length > 0) throw new Error(errors.slice(0, 3).join(" / "));
    });
  } finally {
    await context.close();
    await new Promise((resolve) => session.close(resolve));
    await pub.request({ method: "anvil_setCode", params: [ARC_USDC, "0x"] }).catch(() => undefined);
    await pub.request({ method: "anvil_stopImpersonatingAccount", params: [who] }).catch(() => undefined);
  }
}
