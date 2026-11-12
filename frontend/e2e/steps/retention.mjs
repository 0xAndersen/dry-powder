// The retention layer end to end, from a clean browser in Simple mode: a new trader's Risk Desk starts with limits on;
// lowering the daily loss limit applies at once and raising it waits 24 hours; the session check shows the session's
// net result after a (shortened) stretch of active trading; past the loss limit a new order is refused and says why;
// a weekly review marked done counts for the process streak, which the "Your money" panel shows.
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { walletScript } from "../browser.mjs";
import { RPC_URL } from "../lib.mjs";

export const section = "retention";

const DESK = "dp:risk-desk:v1";

export default async function run({ step, browser, read, addresses, WEB_URL, KRAKEN_URL, shot, sleep }) {
  // An account no other step uses (stack.mjs's own are all spoken for): a fresh key, unlocked on anvil by
  // impersonation, with gas.
  const who = privateKeyToAccount(generatePrivateKey()).address;
  const rpc = async (method, params) => {
    const res = await fetch(RPC_URL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    const body = await res.json();
    if (body.error) throw new Error(`${method}: ${body.error.message}`);
    return body.result;
  };
  await rpc("anvil_impersonateAccount", [who]);
  await rpc("anvil_setBalance", [who, "0x56bc75e2d63100000"]);
  const btc = addresses.markets.find((m) => m.symbol === "BTC-USD").marketId;

  const context = await browser.newContext({ viewport: { width: 1100, height: 900 } });
  await context.addInitScript(walletScript(who));
  const p = await context.newPage();
  const t = (id) => p.getByTestId(id);
  const connect = async () => {
    await t("simple-tiles").waitFor({ timeout: 20_000 });
    await p.waitForTimeout(1_500);
    const button = p.getByRole("button", { name: "Connect wallet", exact: true });
    if ((await button.count()) > 0) await button.first().click();
    await p.getByRole("button", { name: /0x[0-9a-fA-F]{4}…/ }).waitFor({ timeout: 15_000 });
  };
  const openMoney = async () => {
    await t("simple-balance").click();
    await t("simple-account").waitFor({ timeout: 5_000 });
  };

  try {
    await step("retention: a new trader in Simple starts with the Risk Desk's limits on; lowering the loss limit is instant, raising it waits 24 hours", async () => {
      // A first visit lands in Simple, unasked (no chooser).
      await p.goto(`${WEB_URL}/simple/`);
      await connect();
      // Practice money, through the first trade sheet like a new trader would.
      await t("simple-tile-BTC-USD").click();
      await t("simple-trade").waitFor({ timeout: 5_000 });
      await t("simple-up").click();
      if ((await t("simple-get-practice").count()) > 0) {
        await t("simple-get-practice").click();
        await t("simple-place").waitFor({ timeout: 30_000 });
      }
      await p.keyboard.press("Escape");
      await openMoney();
      await t("money-retention").waitFor({ timeout: 5_000 });
      await t("open-risk-desk").filter({ hasText: /loss limit 100 / }).waitFor({ timeout: 20_000 });
      const chip = await t("streak-chip").innerText();
      if (!/starts this week/.test(chip)) throw new Error(`a new trader's streak chip says "${chip}"`);
      await t("open-risk-desk").click();
      await t("risk-desk").waitFor({ timeout: 5_000 });
      if (!/Desk open/.test(await t("desk-status").innerText())) throw new Error("the desk is not open for a new trader");
      if ((await t("desk-dailyLoss-input").inputValue()) !== "100") throw new Error("the default daily loss limit is not 100");
      if ((await t("desk-dailyMargin-input").inputValue()) !== "1000") throw new Error("the default daily margin budget is not 1000");

      await t("desk-dailyLoss-input").fill("2");
      await t("desk-dailyLoss-save").click();
      await t("desk-note").filter({ hasText: /from now/ }).waitFor({ timeout: 5_000 });
      await t("desk-dailyLoss-input").fill("500");
      await t("desk-dailyLoss-save").click();
      const pending = await t("desk-pending-dailyLoss").innerText();
      if (!/500 .* 24 hours after you asked/.test(pending)) throw new Error(`the raise is not held for 24 hours: ${pending}`);
      await t("desk-pending-dailyLoss").getByRole("button").click();
      await t("desk-pending-dailyLoss").waitFor({ state: "detached", timeout: 5_000 });
      const stored = await p.evaluate(() => JSON.parse(localStorage.getItem("dp:prefs:v1")).dailyLossLimit);
      if (stored !== 2) throw new Error(`the loss limit in force is ${stored}, expected 2`);
      await shot(p, "retention-01-risk-desk");
      await p.keyboard.press("Escape");
      await p.keyboard.press("Escape");

      // A shortened session check for the next step (the desk offers 30 minutes to 2 hours).
      await p.evaluate((key) => {
        const desk = JSON.parse(localStorage.getItem(key));
        desk.sessionMinutes = 0.25;
        localStorage.setItem(key, JSON.stringify(desk));
      }, DESK);
      return `account ${who}: defaults on, loss limit lowered to 2 at once, a raise to 500 held for 24 hours and cancelled`;
    });

    await step("retention: the session check after a shortened stretch of active trading shows the session's net result and offers a break", async () => {
      await p.reload();
      await connect();
      await t("today-card").waitFor({ timeout: 15_000 });
      await t("simple-tile-BTC-USD").click();
      await t("simple-trade").waitFor({ timeout: 5_000 });
      await t("simple-up").click();
      // A first trade starts at 2x; the loss-limit step below counts on 10x.
      await t("simple-lev-10").click();
      await t("simple-place").filter({ hasText: /^Up with/ }).waitFor({ timeout: 20_000 });
      await t("simple-place").click();
      await t("simple-position-BTC-USD").waitFor({ timeout: 45_000 });
      const pos = await read(addresses.engine, "PerpEngine", "getPosition", [who, btc]);
      if (pos.slOrderId === 0n) throw new Error("the trade has no stop");
      await t("session-check").waitFor({ timeout: 60_000 });
      const net = await t("session-check-net").innerText();
      if (!/Closed trades this session: .*tUSDC net, after fees and funding/.test(net)) throw new Error(`the session check says "${net}"`);
      await shot(p, "retention-02-session-check");
      await t("session-continue").click();
      await t("session-check").waitFor({ state: "detached", timeout: 5_000 });
      // Back to an hour between checks, so the next steps run without one.
      await p.evaluate((key) => {
        const desk = JSON.parse(localStorage.getItem(key));
        desk.sessionMinutes = 60;
        localStorage.setItem(key, JSON.stringify(desk));
      }, DESK);
      return net.replace(/\s+/g, " ");
    });

    await step("retention: past the daily loss limit a new order is refused, and the button says why", async () => {
      await p.reload();
      await connect();
      await t("simple-position-BTC-USD").waitFor({ timeout: 20_000 });
      // The open position falls 1.2% (a 10x up trade loses about 6 tUSDC, past the limit of 2; its stop is at 5%).
      await fetch(`${KRAKEN_URL}/control/move?feed=BTC&pct=-1.2`);
      try {
        await t("today-block").waitFor({ timeout: 30_000 });
        await t("simple-tile-ETH-USD").click();
        await t("simple-trade").waitFor({ timeout: 5_000 });
        await t("simple-up").click();
        const button = t("simple-place");
        await button.filter({ hasText: /Daily loss limit reached/ }).waitFor({ timeout: 20_000 });
        if (!(await button.isDisabled())) throw new Error("the order button is not disabled past the loss limit");
        const text = (await button.innerText()).replace(/\s+/g, " ");
        if (!/New positions reopen at 00:00 UTC/.test(text)) throw new Error(`the refusal does not say when it lifts: ${text}`);
        await shot(p, "retention-03-loss-limit");
        await p.keyboard.press("Escape");
        // Closing always works: cash the trade out.
        await t("simple-position-BTC-USD").getByTestId("simple-cash-out").click();
        await t("simple-position-BTC-USD").waitFor({ state: "detached", timeout: 45_000 });
        for (let i = 0; ; i += 1) {
          if ((await read(addresses.engine, "PerpEngine", "getPosition", [who, btc])).size === 0n) break;
          if (i === 20) throw new Error("the cash out did not close the position");
          await sleep(500);
        }
        return text;
      } finally {
        await fetch(`${KRAKEN_URL}/control/move?feed=BTC&pct=1.2`).catch(() => {});
      }
    });

    await step("retention: the weekly review shows the week, marking it reviewed counts for the streak, and the Your money chip shows it", async () => {
      await p.goto(`${WEB_URL}/review/`);
      await t("review").waitFor({ timeout: 20_000 });
      await p.waitForTimeout(1_500);
      const button = p.getByRole("button", { name: "Connect wallet", exact: true });
      if ((await button.count()) > 0) await button.first().click();
      await t("review-week-0").click();
      await t("review-trades").filter({ hasText: /^1$/ }).waitFor({ timeout: 30_000 });
      const stops = await t("review-stops").innerText();
      if (stops.trim() !== "100%") throw new Error(`the week's share with a stop is ${stops}`);
      const net = await t("review-net").innerText();
      if (!/^−\d/.test(net.trim())) throw new Error(`the week's net result is ${net}, expected a loss`);
      if (!/Your stop|A stop was in place/.test(await t("review-biggest").innerText())) throw new Error("the biggest loss does not say what its stop did");
      await t("review-try").waitFor();
      await t("review-mark").click();
      await t("review-done").filter({ hasText: /Reviewed/ }).waitFor({ timeout: 5_000 });
      const chip = await t("streak-chip").first().innerText();
      if (!/1 week/.test(chip)) throw new Error(`the review page's streak chip says "${chip}"`);
      await shot(p, "retention-04-review");

      await p.goto(`${WEB_URL}/simple/`);
      await connect();
      await openMoney();
      await t("streak-chip").filter({ hasText: /Process streak: 1 week/ }).waitFor({ timeout: 10_000 });
      await shot(p, "retention-05-streak-chip");
      return `${net.trim()} over 1 trade, 100% with a stop; reviewed; streak: 1 week`;
    });
  } finally {
    await context.close();
    await rpc("anvil_stopImpersonatingAccount", [who]).catch(() => {});
  }
}
