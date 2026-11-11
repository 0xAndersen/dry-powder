// Card payments on a test deployment: the funds sheet's Card tab is the practice version. A new trader (a fresh
// address with gas and nothing else) finds it from the Add tab, sees it asks for no card or personal details, adds
// practice dollars to the wallet, then, with instant trading on, into the trading account with no wallet prompt.
// Each time the balance on chain must rise by exactly the amount and the tab must say so. Then the amount limits,
// and the tab at phone width.
import { fileURLToPath } from "node:url";
import { parseEther } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { walletScript } from "../browser.mjs";
import { walletClient } from "../lib.mjs";

export const section = "card";

const SHOTS = fileURLToPath(new URL("../out/shots/", import.meta.url));
const USDC = 1_000_000n;

export default async function card({ step, read, addresses, browser, pub, DEPLOYER, WEB_URL, sleep, log }) {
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
        return overflow.tall.length > 0 ? `tab labels wrapping past their height: ${overflow.tall.join(", ")}` : "no overflow at 360px";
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
    void sleep;
    void log;
  }
}
