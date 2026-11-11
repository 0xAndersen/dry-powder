// The trade widget end to end. The embed page on its own: BTC-USD's price, a small trade from the test wallet that
// links the builder's referral on the way, the fill and the referral on-chain, then a cash-out from the widget. Then a
// builder copies their widget code from Portfolio and it goes on another site's page (a routed localhost page, so a
// different site from the app): widget.js frames the embed route on its own origin and path, sizes the frame from the
// card's height as it changes, ignores a forged height message, offers the passkey wallet and the full app when no
// browser wallet reaches the frame, and mounts one by hand.
import { randomBytes } from "node:crypto";
import { getAddress } from "viem";
import { walletScript } from "../browser.mjs";
import { walletClient } from "../lib.mjs";

export const section = "widget";

const USDC = 1_000_000n;
const BPS = 10_000n;
const fresh = () => getAddress(`0x${randomBytes(20).toString("hex")}`);
const short = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;

export default async function run({ step, read, shot, addresses, pub, browser, WEB_URL, DEPLOYER, artifact, sleep }) {
  const engineAbi = artifact("PerpEngine").abi;
  const btc = addresses.markets.find((m) => m.symbol === "BTC-USD").marketId;
  const engine = (functionName, args = []) => read(addresses.engine, "PerpEngine", functionName, args);
  const waitEvent = async (eventName, args, fromBlock, timeout = 45_000) => {
    for (const started = Date.now(); Date.now() - started < timeout; await sleep(500)) {
      const [hit] = await pub.getContractEvents({ address: addresses.engine, abi: engineAbi, eventName, args, fromBlock });
      if (hit) return hit;
    }
    throw new Error(`no ${eventName} event within ${timeout / 1000}s`);
  };
  const watchErrors = (p) => {
    const errors = [];
    p.on("pageerror", (e) => errors.push(e.message.slice(0, 200)));
    return errors;
  };

  await step("widget: /embed/ shows BTC-USD's price; a small trade from the test wallet fills and links the builder as referrer; cash out", async () => {
    // A trader nobody else in the run touches (anvil signs for it), with gas and practice money; the builder is any address.
    const trader = fresh();
    const builder = fresh();
    await pub.request({ method: "anvil_impersonateAccount", params: [trader] });
    await pub.request({ method: "anvil_setBalance", params: [trader, "0x56bc75e2d63100000"] });
    const mint = await walletClient(DEPLOYER).writeContract({ address: addresses.usdc, abi: artifact("TestUSDC").abi, functionName: "mint", args: [trader, 1_000n * USDC] });
    await pub.waitForTransactionReceipt({ hash: mint });

    const context = await browser.newContext({ viewport: { width: 420, height: 900 } });
    await context.addInitScript(walletScript(trader));
    const p = await context.newPage();
    const errors = watchErrors(p);
    try {
      await p.goto(`${WEB_URL}/embed/?market=BTC-USD&ref=${builder}`);
      await p.getByTestId("embed").waitFor({ timeout: 20_000 });
      await p.waitForFunction(() => /\d/.test(document.querySelector('[data-testid="simple-price"]')?.textContent ?? ""), null, { timeout: 20_000 });
      const shown = await p.getByTestId("simple-price").innerText();
      const root = await p.evaluate(() => ({ ui: document.documentElement.dataset.ui, embed: document.documentElement.dataset.embed, nav: document.querySelectorAll("nav, header nav").length }));
      if (root.ui !== "simple" || root.embed === undefined) throw new Error(`the widget palette is not applied (${JSON.stringify(root)})`);
      if (root.nav !== 0) throw new Error("the widget shows the app's navigation");
      const powered = p.getByTestId("embed-powered-by");
      const href = new URL(await powered.getAttribute("href"));
      if (href.searchParams.get("market") !== "BTC-USD" || href.searchParams.get("ref") !== builder || (await powered.getAttribute("target")) !== "_blank") {
        throw new Error(`"Powered by Dry Powder" points at ${href} (target ${await powered.getAttribute("target")})`);
      }

      await p.getByTestId("embed-connect").click();
      await p.getByTestId("embed-sign-out").waitFor({ timeout: 15_000 });
      await p.getByTestId("simple-up").click();
      await p.getByRole("button", { name: "10", exact: true }).click();
      // A first trade starts at 2x; this one is checked at 10x.
      await p.getByTestId("simple-lev-10").click();
      // The referral this trader arrived with, offered with the trade (none is set on-chain yet).
      const line = await p.getByTestId("embed-referral").innerText({ timeout: 15_000 });
      if (!line.includes(short(builder))) throw new Error(`the referral line reads: ${line}`);
      await shot(p, "50-widget-embed");

      const fromBlock = await pub.getBlockNumber();
      await p.getByTestId("simple-place").click();
      const card = p.getByTestId("simple-position-BTC-USD");
      await card.waitFor({ timeout: 45_000 });
      const pos = await engine("getPosition", [trader, btc]);
      if (pos.margin !== 10n * USDC || pos.size !== 100n * USDC) throw new Error(`position is ${pos.margin}/${pos.size}, expected 10 margin at 10x`);
      if (pos.slOrderId === 0n) throw new Error("the stop at half was not attached");
      const referrer = await engine("referrerOf", [trader]);
      if (referrer.toLowerCase() !== builder.toLowerCase()) throw new Error(`referrerOf(trader) is ${referrer}, expected the builder ${builder}`);
      const opened = await waitEvent("PositionOpened", { trader }, fromBlock);
      const paid = await waitEvent("ReferralFeePaid", { referrer: builder }, fromBlock);
      const shareBps = await engine("referralShareBps");
      if (paid.args.trader.toLowerCase() !== trader.toLowerCase() || paid.args.amount !== (opened.args.fee * shareBps) / BPS) {
        throw new Error(`the builder was credited ${paid.args.amount} for ${paid.args.trader}; ${(opened.args.fee * shareBps) / BPS} of the ${opened.args.fee} fee was expected`);
      }
      await p.getByTestId("embed-referral").waitFor({ state: "detached", timeout: 15_000 });
      await shot(p, "51-widget-position");

      await card.getByTestId("simple-cash-out").click();
      await card.waitFor({ state: "detached", timeout: 45_000 });
      for (let i = 0; ; i += 1) {
        if ((await engine("getPosition", [trader, btc])).size === 0n) break;
        if (i === 20) throw new Error("the cash out did not close the position");
        await sleep(500);
      }
      if (errors.length > 0) throw new Error(`page errors: ${errors.join(" / ")}`);
      return `price ${shown}; ${trader}: 10 at 10x up, filled at ${Number(opened.args.entryPrice / 10n ** 14n) / 10_000}; builder ${short(builder)} linked and credited ${Number(paid.args.amount) / 1e6}; cashed out`;
    } finally {
      await context.close();
    }
  });

  await step("widget: a builder copies their widget code from Portfolio; on another site it frames embed/ next to widget.js, follows the card's height, ignores forged heights, offers a passkey and the full app", async () => {
    // The builder: any address, signed in on Portfolio (reads only), copies the code from Refer traders.
    const builder = fresh();
    const desk = await browser.newContext({ viewport: { width: 1280, height: 900 }, permissions: ["clipboard-read", "clipboard-write"] });
    await desk.addInitScript(walletScript(builder));
    let snippet;
    try {
      const d = await desk.newPage();
      await d.goto(`${WEB_URL}/portfolio/`);
      const connect = d.getByRole("button", { name: "Connect wallet", exact: true });
      await connect.first().waitFor({ timeout: 20_000 });
      await connect.first().click();
      await d.getByTestId("referral-card").waitFor({ timeout: 20_000 });
      await d.bringToFront();
      await d.getByTestId("referral-widget-copy").click();
      await d.getByTestId("referral-widget-copy").getByText("Copied").waitFor({ timeout: 5_000 });
      snippet = await d.evaluate(() => navigator.clipboard.readText());
    } finally {
      await desk.close();
    }
    const code = `<div data-dry-powder data-market="BTC-USD-TURBO" data-ref="${builder}"></div>\n<script src="${WEB_URL}/widget.js" async></script>`;
    if (snippet !== code) throw new Error(`the copied widget code is: ${snippet}`);

    // The code as pasted into a page of another site, with a fallback link inside the element (mounting replaces it).
    const host = "http://localhost/widget-host/";
    const pasted = snippet.replace("></div>", `><a href="${WEB_URL}/">Trade on Dry Powder</a></div>`);
    const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>A site that embeds Dry Powder</title></head>
<body style="margin:0;padding:24px;background:#efe9dd;font:16px/1.4 system-ui,sans-serif">
<h1 style="font-size:20px">Today's markets</h1>
<div id="first" style="max-width:420px">${pasted}</div>
<div id="second" style="max-width:420px;margin-top:24px"></div>
</body></html>`;
    // No wallet extension here: the frame offers the passkey wallet and the full app instead.
    const context = await browser.newContext({ viewport: { width: 1000, height: 1200 } });
    await context.route(`${host}**`, (route) => route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: html }));
    const p = await context.newPage();
    const errors = watchErrors(p);
    // Chrome's Local Network Access treats a routed page as public, and a public page may not load from loopback (the
    // app here is on 127.0.0.1) unless the visitor allows it. A real host page and the real app are both public; let
    // this host through. Each Chromium knows one of these names; the others are refused, which is fine.
    const cdp = await context.newCDPSession(p);
    const { targetInfo } = await cdp.send("Target.getTargetInfo");
    for (const name of ["loopback-network", "local-network-access", "local-network"]) {
      await cdp.send("Browser.setPermission", { permission: { name }, setting: "granted", origin: new URL(host).origin, browserContextId: targetInfo.browserContextId }).catch(() => {});
    }
    try {
      await p.goto(host);
      const iframe = p.locator("#first iframe");
      await iframe.waitFor({ timeout: 10_000 });
      const src = new URL(await iframe.getAttribute("src"));
      const expected = new URL(`${WEB_URL}/embed/`);
      if (src.origin !== expected.origin || src.pathname !== expected.pathname) throw new Error(`the frame loads ${src}, not the embed route next to widget.js (${expected})`);
      const params = Object.fromEntries(src.searchParams);
      if (JSON.stringify(params) !== JSON.stringify({ market: "BTC-USD-TURBO", ref: builder })) throw new Error(`frame parameters ${JSON.stringify(params)}`);
      const allow = await iframe.getAttribute("allow");
      if (allow !== "publickey-credentials-get *; publickey-credentials-create *; clipboard-write") throw new Error(`allow="${allow}"`);
      if ((await p.locator("#first a").count()) !== 0) throw new Error("the fallback link was left in place");

      const frame = await (await iframe.elementHandle()).contentFrame();
      await frame.getByTestId("embed").waitFor({ timeout: 20_000 });
      await frame.waitForFunction(() => /\d/.test(document.querySelector('[data-testid="simple-price"]')?.textContent ?? ""), null, { timeout: 20_000 });
      await frame.getByTestId("simple-turbo-fee").waitFor({ timeout: 10_000 });
      await frame.getByTestId("embed-no-wallet").waitFor({ timeout: 10_000 });
      await frame.getByTestId("embed-passkey").waitFor();
      const open = new URL(await frame.getByTestId("embed-open-app").getAttribute("href"));
      if (open.searchParams.get("m") !== "BTC-USD-TURBO" || open.searchParams.get("ref") !== builder) throw new Error(`"Open in Dry Powder" points at ${open}`);

      // The frame takes the card's height (the loader starts it at 640 px), and follows it when the card grows.
      const heights = async () => ({
        frame: await p.evaluate(() => document.querySelector("#first iframe").getBoundingClientRect().height),
        card: await frame.evaluate(() => Math.ceil(document.querySelector('[data-testid="embed"]').getBoundingClientRect().height)),
      });
      let h = { frame: 0, card: -10 };
      for (let i = 0; i < 40 && Math.abs(h.frame - h.card) > 1; i += 1, await sleep(250)) h = await heights();
      if (Math.abs(h.frame - h.card) > 1) throw new Error(`the frame is ${h.frame} px for a ${h.card} px card`);
      const before = h.frame;
      await frame.getByRole("button", { name: "Other", exact: true }).click();
      await frame.getByTestId("simple-amount").waitFor();
      await p.waitForFunction((was) => document.querySelector("#first iframe").getBoundingClientRect().height > was, before, { timeout: 5_000 });
      h = await heights();
      if (Math.abs(h.frame - h.card) > 1) throw new Error(`after the card grew the frame is ${h.frame} px for a ${h.card} px card`);

      // A height message from the host page itself (wrong origin and wrong window) changes nothing.
      await p.evaluate(() => window.postMessage({ type: "dry-powder:height", height: 200 }, "*"));
      await sleep(600);
      const after = await p.evaluate(() => document.querySelector("#first iframe").getBoundingClientRect().height);
      if (Math.abs(after - h.frame) > 1) throw new Error(`a forged height message resized the frame to ${after}`);

      // Mounted by hand: dark, starting on Down with 25.
      await p.evaluate(() => {
        window.DryPowderWidget.mount(document.getElementById("second"), { market: "ETH-USD", side: "down", amount: 25, theme: "dark" });
      });
      const second = await (await p.locator("#second iframe").elementHandle()).contentFrame();
      await second.getByTestId("embed").waitFor({ timeout: 20_000 });
      const theme = await second.evaluate(() => document.documentElement.dataset.theme);
      if (theme !== "dark") throw new Error(`theme=dark gave data-theme=${theme}`);
      await second.getByTestId("simple-down").waitFor({ timeout: 20_000 });
      if ((await second.getByTestId("simple-down").getAttribute("aria-pressed")) !== "true") throw new Error("side=down did not start the card on Down");
      if ((await second.getByRole("button", { name: "25", exact: true }).getAttribute("aria-pressed")) !== "true") throw new Error("amount=25 did not start the card on 25");
      await p.waitForFunction(() => document.querySelector("#second iframe").style.height !== "640px", null, { timeout: 10_000 });
      await shot(p, "52-widget-host");
      if (errors.length > 0) throw new Error(`page errors: ${errors.join(" / ")}`);
      return `code copied from Portfolio; frame ${h.frame} px for a ${h.card} px card (grew from ${before}); forged message ignored; passkey and full app offered; dark mount by hand`;
    } finally {
      await context.close();
    }
  });

  await step("widget: in another site's frame the full app refuses to run, and an instant trade waits for a deliberate second click (clickjacking)", async () => {
    const trader = fresh();
    await pub.request({ method: "anvil_impersonateAccount", params: [trader] });
    await pub.request({ method: "anvil_setBalance", params: [trader, "0x56bc75e2d63100000"] });
    const host = "http://localhost/framing-host/";
    const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>A site that frames Dry Powder</title></head>
<body style="margin:0;padding:16px;background:#efe9dd;font:16px/1.4 system-ui,sans-serif;display:flex;gap:16px;align-items:flex-start">
<iframe id="app" src="${WEB_URL}/trade/" style="width:640px;height:520px;border:0"></iframe>
<iframe id="widget" src="${WEB_URL}/embed/?market=BTC-USD" style="width:420px;height:980px;border:0"></iframe>
</body></html>`;
    // The test wallet reaches frames too (init scripts run in every frame), as an extension's provider would.
    const context = await browser.newContext({ viewport: { width: 1140, height: 1040 } });
    await context.addInitScript(walletScript(trader));
    // A frame asked for with _noiov2 plays a browser without IntersectionObserver v2 (Safari, Firefox).
    await context.addInitScript(() => {
      if (location.search.includes("_noiov2") && typeof IntersectionObserverEntry === "function") delete IntersectionObserverEntry.prototype.isVisible;
    });
    await context.route(`${host}**`, (route) => route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: html }));
    const p = await context.newPage();
    const errors = watchErrors(p);
    const cdp = await context.newCDPSession(p);
    const { targetInfo } = await cdp.send("Target.getTargetInfo");
    for (const name of ["loopback-network", "local-network-access", "local-network"]) {
      await cdp.send("Browser.setPermission", { permission: { name }, setting: "granted", origin: new URL(host).origin, browserContextId: targetInfo.browserContextId }).catch(() => {});
    }
    try {
      await p.goto(host);
      // The full app in another site's frame: a notice and a link, nothing that trades.
      const app = await (await p.locator("#app").elementHandle()).contentFrame();
      await app.getByTestId("framed-notice").waitFor({ timeout: 20_000 });
      if ((await app.locator('[data-testid="simple-place"], [data-testid="order-ticket"]').count()) !== 0) throw new Error("the framed full app still renders a way to trade");

      // The widget: connect, turn on instant trading (one wallet transaction), fund the trading account.
      const w = await (await p.locator("#widget").elementHandle()).contentFrame();
      await w.getByTestId("embed").waitFor({ timeout: 20_000 });
      await w.getByTestId("embed-connect").click();
      await w.getByTestId("embed-sign-out").waitFor({ timeout: 15_000 });
      await w.getByTestId("simple-set-up-instant").click();
      await w.getByTestId("instant-enable").click();
      await w.getByText(/Instant trading is on/).waitFor({ timeout: 60_000 });
      await p.keyboard.press("Escape");
      const account = await read(addresses.agentFactory, "AgentAccountFactory", "accountOf", [trader]);
      if (/^0x0{40}$/i.test(account)) throw new Error("no trading account on chain");
      const mint = await walletClient(DEPLOYER).writeContract({ address: addresses.usdc, abi: artifact("TestUSDC").abi, functionName: "mint", args: [account, 1_000n * USDC] });
      await pub.waitForTransactionReceipt({ hash: mint });

      await w.getByTestId("simple-up").click();
      await w.getByRole("button", { name: "10", exact: true }).click();
      const place = w.getByTestId("simple-place");
      await w.waitForFunction(() => {
        const b = document.querySelector('[data-testid="simple-place"]');
        return b && !b.disabled && /Up with/.test(b.textContent ?? "");
      }, null, { timeout: 30_000 });
      const fromBlock = await pub.getBlockNumber();
      await place.click();
      const confirm = w.getByTestId("simple-confirm");
      await confirm.waitFor({ timeout: 5_000 });
      const ordersSince = async () => (await pub.getContractEvents({ address: addresses.engine, abi: engineAbi, eventName: "OrderCreated", fromBlock })).filter((e) => e.args.trader?.toLowerCase() === account.toLowerCase()).length;

      // A click with no pointer on the button (as a disguise would deliver it) and one before the pause: nothing.
      await confirm.dispatchEvent("click");
      await sleep(1_200);
      await confirm.dispatchEvent("click");
      await sleep(1_500);
      if ((await confirm.getAttribute("data-armed")) !== "false") throw new Error("the confirm armed without a pointer movement on it");
      if ((await ordersSince()) !== 0) throw new Error("a click that never moved onto the confirm button placed an order");

      const armed = async (want, timeout) => {
        try {
          await w.waitForFunction((v) => document.querySelector('[data-testid="simple-confirm"]')?.dataset.armed === v, want, { timeout });
        } catch {
          const b = await confirm.evaluate((el) => ({ text: el.textContent, armed: el.dataset.armed }));
          throw new Error(`the confirm button did not become armed=${want}: it reads "${b.text}" (armed=${b.armed})`);
        }
      };

      // Where the browser can tell (IntersectionObserver v2), a page element laid over the frame pauses the confirm,
      // even one that lets clicks through (pointer-events: none) and is all but transparent.
      const iov2 = await w.evaluate(() => "isVisible" in IntersectionObserverEntry.prototype);
      let coveredNote = "IntersectionObserver v2 unavailable, cover check skipped";
      if (iov2) {
        await p.evaluate(() => {
          const r = document.getElementById("widget").getBoundingClientRect();
          const veil = Object.assign(document.createElement("div"), { id: "veil" });
          Object.assign(veil.style, { position: "absolute", left: `${r.left + window.scrollX}px`, top: `${r.top + window.scrollY}px`, width: `${r.width}px`, height: `${r.height}px`, pointerEvents: "none", opacity: "0.02", background: "#000" });
          document.body.appendChild(veil);
        });
        await confirm.hover();
        await sleep(1_500);
        const b = await confirm.evaluate((el) => ({ text: el.textContent, armed: el.dataset.armed }));
        if (b.armed !== "false" || !/covered/.test(b.text)) throw new Error(`under a page veil the confirm reads "${b.text}" (armed=${b.armed})`);
        await p.evaluate(() => document.getElementById("veil").remove());
        coveredNote = "a near-transparent veil over the frame paused it";
      }

      // A real click: the pointer moves onto the button, the pause is over, nothing covers it, and the trade goes.
      await confirm.hover();
      await armed("true", 5_000);
      await confirm.click();
      await w.getByTestId("simple-position-BTC-USD").waitFor({ timeout: 45_000 });
      const pos = await engine("getPosition", [account, btc]);
      if (pos.margin !== 10n * USDC) throw new Error(`the trading account's position has margin ${pos.margin}, expected 10`);
      await shot(p, "53-widget-guarded");

      // A browser that cannot tell whether the card is covered: no in-frame instant trade, a link to the full app.
      await p.evaluate((src) => {
        const f = Object.assign(document.createElement("iframe"), { id: "legacy", src });
        Object.assign(f.style, { width: "420px", height: "980px", border: "0" });
        document.body.appendChild(f);
      }, `${WEB_URL}/embed/?market=ETH-USD&_noiov2=1`);
      const legacy = await (await p.locator("#legacy").elementHandle()).contentFrame();
      await legacy.getByTestId("embed").waitFor({ timeout: 20_000 });
      await legacy.getByTestId("simple-up").click();
      await legacy.getByRole("button", { name: "10", exact: true }).click();
      const open = legacy.getByTestId("simple-open-app");
      await open.waitFor({ timeout: 20_000 });
      const href = new URL(await open.getAttribute("href"));
      if ((await open.getAttribute("target")) !== "_blank" || !href.href.startsWith(WEB_URL)) throw new Error(`without IntersectionObserver v2 the card links to ${href} (target ${await open.getAttribute("target")})`);
      if ((await legacy.getByTestId("simple-confirm").count()) !== 0 || (await legacy.locator('button[data-testid="simple-place"]').count()) !== 0) throw new Error("without IntersectionObserver v2 the framed card still offers an in-frame instant trade");

      if (errors.length > 0) throw new Error(`page errors: ${errors.join(" / ")}`);
      return `framed full app shows only a notice; pointerless and early confirms ignored; ${coveredNote}; hovered confirm placed 10 at 10x through the trading account; without IOv2 the card links to the full app`;
    } finally {
      await context.close();
    }
  });
}
