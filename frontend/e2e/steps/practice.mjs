// The first minutes in the app: a first visit lands in Simple with nothing in the way; the Practice | Live toggle
// shows Live locked; sign-in buttons open the sign-in sheet with no extension, and for a passkey user even with one;
// the passkey stays unlocked across page changes (client-side navigation, nothing stored); the trade sheet says when
// the wallet has no gas and carries on by itself once gas arrives; a first trade leads with "Most you can lose",
// starts at 2x with the stop at half, and after a losing close shows the net loss and offers a review, not another
// trade. Then "Run this live" in the Agent Studio. Passkeys need a named host, so those pages run on localhost.
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { getAddress, parseEther } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { walletScript } from "../browser.mjs";
import { BASE_PATH, PORTS, walletClient } from "../lib.mjs";

export const section = "practice";

const SHOTS = fileURLToPath(new URL("../out/shots/", import.meta.url));
const short = (address) => `${address.slice(0, 6)}…${address.slice(-4)}`;
const fresh = () => getAddress(`0x${randomBytes(20).toString("hex")}`);
const amount = (text) => Number(String(text).replace(/[^0-9.]/g, ""));

/** Chrome's virtual authenticator with the PRF extension stands in for Face ID or Touch ID. */
async function addAuthenticator(context, page) {
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable", { enableUI: false });
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", ctap2Version: "ctap2_1", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, hasPrf: true, automaticPresenceSimulation: true },
  });
}

export default async function practice({ step, browser, newPage, read, addresses, pub, WEB_URL, KRAKEN_URL, DEPLOYER, sleep }) {
  const local = `http://localhost:${PORTS.web}${BASE_PATH}`;
  const snap = (p, name) => p.waitForTimeout(300).then(() => p.screenshot({ path: `${SHOTS}${name}.png` }));

  await step("practice: a first visit lands in Simple with no chooser; the Simple/Advanced switch and Practice | Live are in the header, at phone width too", async () => {
    const { page: p, context } = await newPage(browser, { viewport: { width: 360, height: 780 } });
    try {
      await p.goto(`${WEB_URL}/`);
      await p.waitForURL(/\/simple\/?(\?|$)/, { timeout: 10_000 });
      await p.getByTestId("simple-tiles").waitFor({ timeout: 20_000 });
      await p.waitForTimeout(1_500);
      if ((await p.getByTestId("mode-chooser").count()) > 0) throw new Error("the mode chooser still opens");
      if ((await p.locator('[role="dialog"]').count()) > 0) throw new Error("a dialog blocks the first visit");
      const stored = await p.evaluate(() => localStorage.getItem("dp:ui-mode:v1"));
      if (stored !== null) throw new Error(`a mode was stored without a choice: ${stored}`);
      await p.getByTestId("mode-switch").waitFor({ state: "visible", timeout: 5_000 });
      await p.getByTestId("network-toggle").waitFor({ state: "visible", timeout: 5_000 });
      if ((await p.getByTestId("network-practice").getAttribute("aria-pressed")) !== "true") throw new Error("Practice is not the default");
      // The passkey way in shows at phone width too (it was desktop-only).
      await p.getByTestId("open-sign-in").waitFor({ state: "visible", timeout: 5_000 });
      const [scroll, inner] = await p.evaluate(() => [document.documentElement.scrollWidth, window.innerWidth]);
      if (scroll > inner + 1) throw new Error(`horizontal overflow at 360px: ${scroll} > ${inner}`);
      await snap(p, "60-practice-first-visit");
      // On a phone the toggle sits at the left of the header: the locked note still opens fully on screen.
      await p.getByTestId("network-live").click();
      const box = await p.getByTestId("live-locked").boundingBox();
      if (!box || box.x < 0 || box.x + box.width > inner + 1) throw new Error(`the Live note is cut off at 360px: ${JSON.stringify(box)}`);
      await p.keyboard.press("Escape");
      return "Simple, no dialog, nothing stored; Practice selected; passkey button visible and the Live note on screen at 360px";
    } finally {
      await context.close();
    }
  });

  await step("practice: Live is shown locked (opens after the mainnet audit), in Simple and in Advanced, and Practice marks the money", async () => {
    const { page: p, context } = await newPage(browser);
    try {
      await p.goto(`${WEB_URL}/simple/`);
      await p.getByTestId("simple-tiles").waitFor({ timeout: 20_000 });
      // Locked, and named so: "Live: locked. Live trading opens after the mainnet audit." (it still opens the note).
      const live = p.getByTestId("network-live");
      if ((await live.getAttribute("data-locked")) === null) throw new Error("Live is not marked as locked");
      await p.getByRole("button", { name: /^Live\s*:\s*locked\.\s*Live trading opens after the mainnet audit/ }).waitFor({ timeout: 5_000 });
      await live.click();
      const note = await p.getByTestId("live-locked").innerText({ timeout: 5_000 });
      if (!/Live trading opens after the mainnet audit/.test(note)) throw new Error(`the locked note reads: ${note}`);
      if ((await p.getByTestId("network-toggle").getAttribute("data-mode")) !== "practice") throw new Error("clicking a locked Live left Practice");
      if ((await p.evaluate(() => localStorage.getItem("dp:network:v1"))) === '"live"') throw new Error("Live was stored while locked");
      await snap(p, "61-live-locked");
      await p.keyboard.press("Escape");
      // Advanced: the same toggle in the terminal's header, and the order ticket's risk card wears the practice mark.
      await p.getByTestId("mode-advanced").click();
      await p.waitForURL(/\/trade\/?(\?|$)/, { timeout: 10_000 });
      await p.getByTestId("market-price").waitFor({ timeout: 20_000 });
      const terminalLive = p.getByTestId("network-live");
      await terminalLive.waitFor({ state: "visible", timeout: 5_000 });
      if ((await terminalLive.getAttribute("data-locked")) === null) throw new Error("Live is not locked in the Advanced header");
      await p.getByTestId("risk-summary").getByTestId("practice-mark").waitFor({ state: "visible", timeout: 10_000 });
      return "locked in both headers, with the audit note; the risk card carries the Practice mark";
    } finally {
      await context.close();
    }
  });

  await step("practice: with no wallet extension, the trade sheet's and the ticket's sign-in buttons open the sign-in sheet with all three ways in", async () => {
    const { page: p, context } = await newPage(browser, { wallet: false });
    try {
      await p.goto(`${WEB_URL}/simple/?m=BTC-USD`);
      await p.getByTestId("simple-trade").waitFor({ timeout: 20_000 });
      await p.getByTestId("simple-up").click();
      await p.getByTestId("simple-sign-in").click();
      const sheet = p.getByTestId("sign-in-sheet");
      await sheet.waitFor({ timeout: 5_000 });
      for (const id of ["passkey-create", "connect-browser-wallet", "practice-device"]) await sheet.getByTestId(id).waitFor({ timeout: 5_000 });
      await sheet.getByTestId("practice-device").click();
      await sheet.getByTestId("practice-device-note").waitFor({ timeout: 5_000 });
      await snap(p, "62-sign-in-sheet");
      await p.goto(`${WEB_URL}/trade/?market=BTC-USD`);
      await p.getByTestId("market-price").waitFor({ timeout: 20_000 });
      await p.getByTestId("ticket-sign-in").click();
      await p.getByTestId("sign-in-sheet").waitFor({ timeout: 5_000 });
      return "Simple sheet and order ticket both open the sheet (it was a silent no-op)";
    } finally {
      await context.close();
    }
  });

  await step("practice: a passkey user's sign-in button opens the sheet even with an extension, and the passkey stays unlocked across page changes", async () => {
    const { page: p, context, problems } = await newPage(browser, { wallet: false });
    // An extension is installed too: the passkey user must still get their passkey, not a wallet pop-up.
    await context.addInitScript(walletScript(fresh()));
    await context.addInitScript(() => {
      window.__walletAsks = 0;
      const wrap = () => {
        const eth = window.ethereum;
        if (!eth || eth.__wrapped) return;
        const original = eth.request.bind(eth);
        eth.request = (args) => {
          if (args.method === "eth_requestAccounts") window.__walletAsks += 1;
          return original(args);
        };
        eth.__wrapped = true;
      };
      wrap();
      document.addEventListener("DOMContentLoaded", wrap);
    });
    try {
      await addAuthenticator(context, p);
      await p.goto(`${local}/simple/`);
      await p.getByTestId("simple-tiles").waitFor({ timeout: 20_000 });
      await p.getByTestId("open-sign-in").click();
      await p.getByTestId("passkey-create").click();
      await p.getByTestId("signin-address").waitFor({ timeout: 15_000 });
      const [record] = await p.evaluate(() => JSON.parse(localStorage.getItem("dp:passkeys:v1") ?? "[]"));
      if (!record) throw new Error("no passkey was remembered");
      const address = record.address;
      await p.keyboard.press("Escape");
      await p.getByTestId("sign-in-sheet").waitFor({ state: "detached", timeout: 5_000 });
      await p.getByRole("button", { name: short(address) }).first().click();
      await p.getByRole("menuitem", { name: "Sign out" }).click();
      await p.getByRole("button", { name: "Connect wallet", exact: true }).waitFor({ timeout: 10_000 });

      await p.getByTestId("simple-tile-BTC-USD").click();
      await p.getByTestId("simple-trade").waitFor({ timeout: 5_000 });
      await p.getByTestId("simple-sign-in").click();
      const resume = p.getByTestId("passkey-continue");
      await resume.waitFor({ timeout: 5_000 });
      if (!(await resume.innerText()).includes(short(address))) throw new Error("the sheet does not offer the remembered passkey");
      const asks = await p.evaluate(() => window.__walletAsks);
      if (asks !== 0) throw new Error(`the extension was asked for accounts ${asks} time(s) instead of opening the sheet`);
      await resume.click();
      await p.getByTestId("signin-address").waitFor({ timeout: 15_000 });
      await p.keyboard.press("Escape");
      await p.getByTestId("sign-in-sheet").waitFor({ state: "detached", timeout: 5_000 });
      await p.keyboard.press("Escape");

      // Page changes: Simple to Advanced with the switch, then a nav link. Neither reloads the page.
      await p.evaluate(() => {
        window.__samePage = "yes";
      });
      const signedIn = () => p.getByRole("button", { name: short(address) }).first().waitFor({ state: "visible", timeout: 10_000 });
      await p.getByTestId("mode-advanced").click();
      await p.waitForURL(/\/trade\/?(\?|$)/, { timeout: 10_000 });
      await p.getByTestId("market-price").waitFor({ timeout: 20_000 });
      await signedIn();
      await p.getByRole("link", { name: "Portfolio", exact: true }).first().click();
      await p.waitForURL(/\/portfolio\/?(\?|$)/, { timeout: 10_000 });
      await signedIn();
      if ((await p.getByRole("button", { name: "Connect wallet", exact: true }).count()) > 0) throw new Error("signed out after a page change");
      if ((await p.evaluate(() => window.__samePage)) !== "yes") throw new Error("the page reloaded on navigation");
      // Unlocked in memory only: no storage holds the wallet key.
      const values = await p.evaluate(() => [...Object.keys(localStorage).map((k) => localStorage.getItem(k) ?? ""), ...Object.keys(sessionStorage).map((k) => sessionStorage.getItem(k) ?? "")]);
      const leaked = values.flatMap((v) => v.match(/0x[0-9a-fA-F]{64}/g) ?? []).filter((hex) => {
        try {
          return privateKeyToAccount(hex).address === address;
        } catch {
          return false;
        }
      });
      if (leaked.length > 0) throw new Error("the passkey wallet's key was written to the browser's storage");
      const errors = problems.filter((x) => x.startsWith("pageerror"));
      if (errors.length > 0) throw new Error(errors.slice(0, 2).join(" / "));
      return `${short(address)}: sheet, not the extension; still signed in on /trade and /portfolio without a reload; key not stored`;
    } finally {
      await context.close();
    }
  });

  // One fresh wallet for the gas and first-trade steps: anvil signs for it, and it starts with no gas at all.
  const who = fresh();
  let p = null;
  let context = null;
  const btc = addresses.markets.find((m) => m.symbol === "BTC-USD").marketId;

  await step("practice: a wallet with no gas sees one line with free test gas, and the sheet carries on by itself when gas arrives", async () => {
    await pub.request({ method: "anvil_impersonateAccount", params: [who] });
    await pub.request({ method: "anvil_setBalance", params: [who, "0x0"] });
    ({ page: p, context } = await newPage(browser, { wallet: false }));
    await context.addInitScript(walletScript(who));
    await p.goto(`${WEB_URL}/simple/?m=BTC-USD`);
    await p.getByTestId("simple-trade").waitFor({ timeout: 20_000 });
    await p.getByTestId("simple-up").click();
    await p.getByTestId("simple-sign-in").click();
    const sheet = p.getByTestId("simple-trade");
    const line = sheet.getByTestId("simple-gas");
    await line.waitFor({ timeout: 15_000 });
    if (!/Get free test gas/.test(await line.innerText())) throw new Error(`the gas line reads: ${await line.innerText()}`);
    const href = await sheet.getByTestId("simple-gas-faucet").getAttribute("href");
    if (href !== "https://faucet.circle.com") throw new Error(`the faucet link goes to ${href}`);
    if (!(await sheet.getByTestId("simple-wait-gas").isDisabled())) throw new Error("the sheet offers a step it cannot pay for");
    // The page behind the sheet says the same instead of offering practice money it cannot send.
    await p.getByTestId("simple-hero-gas").waitFor({ state: "attached", timeout: 5_000 });
    await snap(p, "63-no-gas");
    const hash = await walletClient(DEPLOYER).sendTransaction({ to: who, value: parseEther("1") });
    await pub.waitForTransactionReceipt({ hash });
    await line.waitFor({ state: "detached", timeout: 15_000 });
    await p.getByTestId("simple-get-practice").waitFor({ timeout: 10_000 });
    return `${short(who)}: the line, then 1 USDC of gas and the next step (practice money) without a click`;
  });

  await step("practice: a first trade leads with Most you can lose, starts at 2x with the stop at half; a losing close shows the net loss and offers a review, not another trade", async () => {
    if (!p) throw new Error("skipped: the gas step did not open the sheet");
    try {
      await p.getByTestId("simple-get-practice").click();
      await p.getByTestId("simple-place").waitFor({ timeout: 30_000 });
      // Worst case first: the risk box opens with the most the trade can cost, before the fuse.
      const lead = p.getByTestId("simple-risk-lead");
      await lead.waitFor({ timeout: 5_000 });
      const first = await p.evaluate(() => {
        const leadEl = document.querySelector('[data-testid="simple-risk-lead"]');
        const fuse = document.querySelector('[data-testid="simple-fuse-text"]');
        return !!leadEl && !!fuse && !!(leadEl.compareDocumentPosition(fuse) & Node.DOCUMENT_POSITION_FOLLOWING);
      });
      if (!first) throw new Error("Most you can lose does not lead the risk box");
      if (!/Most you can lose/.test(await lead.innerText())) throw new Error(`the lead reads: ${await lead.innerText()}`);
      if ((await p.getByTestId("simple-lev-2").getAttribute("aria-pressed")) !== "true") throw new Error("the first trade does not start at 2x");
      await p.getByTestId("simple-first-trade").waitFor({ timeout: 5_000 });
      if (!(await p.getByTestId("simple-protect").isChecked())) throw new Error("the stop at half is not on");
      await p.getByTestId("simple-trade").getByTestId("practice-mark").first().waitFor({ state: "visible", timeout: 5_000 });
      const maxLoss = amount(await p.getByTestId("simple-max-loss").innerText());
      if (!(maxLoss > 50 && maxLoss < 51)) throw new Error(`most you can lose is ${maxLoss}, expected 50 plus fees`);
      if ((await p.getByTestId("simple-place").getAttribute("data-dir")) !== null) throw new Error("the confirm button is coloured by direction");
      await snap(p, "64-first-trade");

      await p.getByTestId("simple-place").click();
      const card = p.getByTestId("simple-position-BTC-USD");
      await card.waitFor({ timeout: 45_000 });
      const pos = await read(addresses.engine, "PerpEngine", "getPosition", [who, btc]);
      if (pos.margin !== 50_000_000n || pos.size !== 100_000_000n) throw new Error(`position is ${pos.margin}/${pos.size}, expected 50 at 2x`);
      if (pos.slOrderId === 0n) throw new Error("the stop at half was not attached");

      // The price falls 1.5%: at 2x the trade is down about 3% of what was put in, before fees.
      await fetch(`${KRAKEN_URL}/control/move?feed=BTC&pct=-1.5`);
      await sleep(4_000);
      try {
        await card.getByTestId("simple-cash-out").click({ timeout: 20_000 });
      } catch (error) {
        // Say why: the harness keeps only the first lines of Playwright's call log.
        await snap(p, "65x-cash-out");
        const state = await p.evaluate(() => {
          const el = document.querySelector('[data-testid="simple-position-BTC-USD"] [data-testid="simple-cash-out"]');
          el?.scrollIntoView({ block: "center" });
          const r = el?.getBoundingClientRect();
          const top = r ? document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) : null;
          return {
            card: document.querySelectorAll('[data-testid="simple-position-BTC-USD"]').length,
            button: !!el,
            disabled: el ? el.disabled : null,
            text: el?.textContent ?? null,
            dialogs: document.querySelectorAll('[role="dialog"]').length,
            onTop: top ? `${top.tagName.toLowerCase()} ${top.getAttribute("data-testid") ?? ""} ${String(top.className).slice(0, 50)}` : null,
          };
        });
        throw new Error(`Cash out cannot be clicked: ${JSON.stringify(state)} (${String(error?.message ?? error).split("\n")[0]})`);
      }
      await card.waitFor({ state: "detached", timeout: 45_000 });
      const result = p.getByTestId("simple-result");
      await result.waitFor({ timeout: 30_000 });
      if ((await result.getAttribute("data-outcome")) !== "loss") throw new Error(`the close reads as ${await result.getAttribute("data-outcome")}`);
      const net = await p.getByTestId("simple-result-net").innerText();
      if (!/^−\$\d/.test(net.trim())) throw new Error(`the net result reads ${net}`);
      const text = await result.innerText();
      if (/again/i.test(text)) throw new Error(`the result prompts another trade: ${text.replace(/\s+/g, " ")}`);
      if ((await p.locator('[class*="confetti"]').count()) > 0) throw new Error("confetti");
      await snap(p, "65-losing-close");

      await p.getByTestId("simple-review").click();
      const review = p.getByTestId("simple-review-sheet");
      await review.waitFor({ timeout: 5_000 });
      await review.getByTestId("review-unsure").click();
      await review.getByTestId("review-explainer").waitFor({ timeout: 5_000 });
      await review.getByTestId("review-note").fill("Bought into a falling market; the stop was far, the size small.");
      await review.getByTestId("review-save").click();
      await review.waitFor({ state: "detached", timeout: 5_000 });
      const journal = await p.evaluate(() => JSON.parse(localStorage.getItem("dp:journal:v1") ?? "{}"));
      const entries = Object.values(journal);
      if (!entries.some((e) => e.tags.includes("Review") && /falling market/.test(e.note))) throw new Error("the review was not saved to the journal");
      // Seen once: the result does not come back.
      await p.waitForTimeout(1_000);
      if ((await p.getByTestId("simple-result").count()) > 0) throw new Error("the result is still shown after the review");
      return `max loss ${maxLoss}, 50 at 2x with a stop; closed ${net.trim()} net; reviewed into the journal`;
    } finally {
      await context?.close();
    }
  });

  await step("practice: with a live deployment configured, the first switch to Live asks first and sets loss limits; Live caps leverage at 1000x until eligible; Practice is one tap back", async () => {
    const { page: s, context: c } = await newPage(browser, { wallet: false });
    try {
      // config.json in the Practice and Live shape: the same contracts posing as a live deployment on chain 5042.
      await s.route("**/config.json*", async (route) => {
        const res = await route.fetch();
        const flat = await res.json();
        await route.fulfill({ response: res, json: { networks: { practice: flat, live: { ...flat, chainId: 5042, collateralIsTest: false, collateralSymbol: "USDC" } } } });
      });
      await s.goto(`${WEB_URL}/simple/`);
      await s.getByTestId("simple-tiles").waitFor({ timeout: 20_000 });
      const live = s.getByTestId("network-live");
      if ((await live.getAttribute("data-locked")) !== null) throw new Error("Live is locked although a live deployment is configured");
      await live.click();
      const sheet = s.getByTestId("live-confirm");
      await sheet.waitFor({ timeout: 5_000 });
      if (!(await sheet.getByTestId("live-limits").isChecked())) throw new Error("loss limits are not on by default");
      await sheet.getByTestId("live-daily-loss").fill("40");
      await snap(s, "66-live-confirm");
      await sheet.getByTestId("live-confirm-yes").click();
      await s.locator('[data-testid="network-toggle"][data-mode="live"]').waitFor({ timeout: 10_000 });
      await s.getByTestId("simple-tiles").waitFor({ timeout: 20_000 });
      const stored = await s.evaluate(() => ({
        prefs: JSON.parse(localStorage.getItem("dp:prefs:v1") ?? "{}"),
        confirmed: JSON.parse(localStorage.getItem("dp:live-confirmed:v1") ?? "{}"),
      }));
      if (stored.prefs.dailyLossLimit !== 40 || stored.prefs.coolOffMinutes !== 60) throw new Error(`limits stored as ${JSON.stringify(stored.prefs)}`);
      if (!stored.confirmed["5042"]) throw new Error("the confirmation was not remembered");

      // Live: no practice mark, and leverage above 1000x waits for the eligibility check.
      await s.getByTestId("simple-tile-EUR-USD-TURBO").click();
      await s.getByTestId("simple-risk-lead").waitFor({ timeout: 10_000 });
      if ((await s.getByTestId("simple-risk-lead").getByTestId("practice-mark").count()) > 0) throw new Error("the practice mark shows in Live");
      await s.getByTestId("simple-eligibility").waitFor({ timeout: 5_000 });
      if ((await s.getByTestId("simple-lev-5000").count()) > 0) throw new Error("5000x is offered in Live before the eligibility check");
      await s.getByTestId("simple-lev-1000").waitFor({ timeout: 5_000 });
      await s.getByTestId("simple-eligibility-open").click();
      await s.getByTestId("eligibility-sheet").waitFor({ timeout: 5_000 });
      await s.keyboard.press("Escape");
      await s.keyboard.press("Escape");

      // Back to Practice at once, with no sheet; Live again without asking twice.
      await s.getByTestId("network-practice").click();
      await s.locator('[data-testid="network-toggle"][data-mode="practice"]').waitFor({ timeout: 10_000 });
      if ((await s.getByTestId("live-confirm").count()) > 0) throw new Error("going back to Practice asked for confirmation");
      await s.getByTestId("simple-tiles").waitFor({ timeout: 20_000 });
      await s.getByTestId("simple-tile-EUR-USD-TURBO").click();
      await s.getByTestId("simple-lev-5000").waitFor({ timeout: 10_000 });
      await s.keyboard.press("Escape");
      await s.getByTestId("network-live").click();
      await s.locator('[data-testid="network-toggle"][data-mode="live"]').waitFor({ timeout: 10_000 });
      if ((await s.getByTestId("live-confirm").count()) > 0) throw new Error("Live asked for confirmation a second time");
      return "confirmed once with a 40/day limit and a 1 h pause; Live capped at 1000x with the check offered; Practice back to 5000x";
    } finally {
      await c.close();
    }
  });

  await step("practice: Run this live in the Agent Studio keeps the strategy for Live", async () => {
    const { page: s, context: c } = await newPage(browser);
    try {
      await s.goto(`${WEB_URL}/agents/`);
      await s.getByTestId("studio").waitFor({ timeout: 20_000 });
      const save = s.getByTestId("run-live-save");
      await save.waitFor({ timeout: 20_000 });
      await s.waitForFunction(() => document.querySelector('[data-testid="run-live-save"]')?.disabled === false, null, { timeout: 20_000 });
      await save.click();
      const note = await s.getByTestId("run-live-note").innerText();
      if (!/Saved for Live/.test(note) || !/mainnet audit/.test(note)) throw new Error(`the note reads: ${note}`);
      const stored = await s.evaluate(() => JSON.parse(localStorage.getItem("dp:saved-strategies:v1") ?? "{}"));
      const [saved] = stored.live ?? [];
      if (!saved || !saved.symbol || !saved.form || saved.form.margin === undefined) throw new Error(`nothing kept for Live: ${JSON.stringify(stored).slice(0, 200)}`);
      return `${saved.kind} on ${saved.symbol} kept for Live`;
    } finally {
      await c.close();
    }
  });
}
