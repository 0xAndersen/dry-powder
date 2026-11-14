// Market data: funding and open-interest history on the Markets page, the chart wall (/charts/) and the depth view (/depth/).
// The local stack publishes no stats.json, so the history runs on live samples only; that path is what is checked.
// The exchanges' sockets are out of reach here; the steps that need them get frames from e2e/venue-mock.mjs.
import { routeVenues } from "../venue-mock.mjs";

export const section = "market-data";

export default async function marketData({ step, page, t, shot, newPage, browser, WEB_URL, KRAKEN_URL, read, addresses, UI_TRADER, ensureWallet, submitTicket, waitFilled, waitPosition, sleep }) {
  await step("markets: a market's funding and open-interest history unfolds, live samples without an indexer", async () => {
    await page.goto(`${WEB_URL}/markets/`);
    await t("market-row-BTC-USD").waitFor({ timeout: 20_000 });
    // The table's toggle (the phone card's twin is hidden at this width).
    await t("history-toggle-BTC-USD").first().click();
    const panel = t("market-history-BTC-USD").first();
    await panel.waitFor({ timeout: 5_000 });
    await panel.getByTestId("history-source").getByText(/Live samples since this page opened/).waitFor({ timeout: 10_000 });
    // The first live sample fills the legend: funding a year and long / short open interest.
    await panel.getByTestId("history-funding").filter({ hasText: /%/ }).waitFor({ timeout: 20_000 });
    const funding = (await panel.getByTestId("history-funding").innerText()).replace(/\s+/g, " ");
    const oi = (await panel.getByTestId("history-oi").innerText()).replace(/\s+/g, " ");
    if (!/\d/.test(oi)) throw new Error(`no open interest shown: ${oi}`);
    await panel.locator("canvas").first().waitFor({ timeout: 5_000 });
    for (const r of ["7d", "30d", "24h"]) {
      await panel.getByTestId(`history-range-${r}`).click();
      if ((await panel.getByTestId(`history-range-${r}`).getAttribute("aria-pressed")) !== "true") throw new Error(`range ${r} did not apply`);
    }
    await shot(page, "30-market-history");
    await t("history-toggle-BTC-USD").first().click();
    await t("market-history-BTC-USD").first().waitFor({ state: "detached", timeout: 5_000 });
    return `BTC-USD funding ${funding}, open interest ${oi}`;
  });

  await step("markets on a phone: the history opens inside the card without horizontal overflow", async () => {
    const { page: phone, context } = await newPage(browser, { viewport: { width: 390, height: 844 } });
    try {
      await phone.goto(`${WEB_URL}/markets/`);
      const card = phone.getByTestId("market-card-ETH-USD");
      await card.waitFor({ timeout: 20_000 });
      await card.getByTestId("history-toggle-ETH-USD").click();
      const panel = card.getByTestId("funding-oi-panel");
      await panel.waitFor({ timeout: 5_000 });
      await panel.getByTestId("history-funding").filter({ hasText: /%/ }).waitFor({ timeout: 20_000 });
      await panel.locator("canvas").first().waitFor({ timeout: 5_000 });
      const [scroll, inner] = await phone.evaluate(() => [document.documentElement.scrollWidth, window.innerWidth]);
      if (scroll > inner + 1) throw new Error(`horizontal overflow: ${scroll} > ${inner}`);
      await phone.screenshot({ path: shotPath("m-market-history") });
      // The card's link still opens the market; the toggle did not navigate.
      if (!/\/markets\/?$/.test(new URL(phone.url()).pathname)) throw new Error(`the toggle navigated to ${phone.url()}`);
    } finally {
      await context.close();
    }
  });

  await step("chart wall: four charts with their own market and interval, remembered after a reload", async () => {
    await page.goto(`${WEB_URL}/markets/`);
    await t("open-chart-wall").click();
    await t("chart-wall").waitFor({ timeout: 20_000 });
    await t("wall-layout-4").click();
    const cells = page.locator('[data-testid^="wall-cell-"]');
    await t("wall-cell-3").waitFor({ timeout: 10_000 });
    if ((await cells.count()) !== 4) throw new Error(`${await cells.count()} charts for layout 4`);
    const second = t("wall-cell-1");
    await second.getByTestId("wall-market").selectOption({ label: "ETH-USD" });
    await second.getByTestId("wall-interval-60").click();
    await page.waitForFunction(() => {
      const el = document.querySelector('[data-testid="wall-cell-1"]');
      return el?.getAttribute("data-market") === "ETH-USD" && el?.getAttribute("data-resolution") === "60";
    }, null, { timeout: 5_000 });
    for (let k = 0; k < 4; k += 1) await t(`wall-cell-${k}`).locator("canvas").first().waitFor({ timeout: 10_000 });
    // Every chart gets a real drawing area, not just its header.
    const heights = await cells.evaluateAll((els) => els.map((e) => Math.max(0, ...[...e.querySelectorAll("canvas")].map((c) => c.getBoundingClientRect().height))));
    if (heights.some((h) => h < 150)) throw new Error(`chart areas too small: ${heights.map(Math.round).join(", ")} px`);
    const markets = await cells.evaluateAll((els) => els.map((e) => e.getAttribute("data-market")));
    await shot(page, "31-chart-wall");

    await page.reload();
    await t("wall-cell-3").waitFor({ timeout: 20_000 });
    if ((await cells.count()) !== 4) throw new Error("the layout was not remembered");
    const market = await t("wall-cell-1").getAttribute("data-market");
    const res = await t("wall-cell-1").getAttribute("data-resolution");
    if (market !== "ETH-USD" || res !== "60") throw new Error(`after a reload chart 2 shows ${market} at ${res}`);
    const href = (await t("wall-cell-1").getByTestId("wall-trade").getAttribute("href")) ?? "";
    if (!/trade\/?\?(.*&)?market=ETH-USD/.test(href)) throw new Error(`chart 2 trades through ${href}`);

    await t("wall-layout-6").click();
    await t("wall-cell-5").waitFor({ timeout: 10_000 });
    if ((await cells.count()) !== 6) throw new Error(`${await cells.count()} charts for layout 6`);
    await t("wall-layout-1").click();
    await t("wall-cell-1").waitFor({ state: "detached", timeout: 5_000 });
    return `${markets.join(", ")}; chart 2 kept ETH-USD at 1h after a reload`;
  });

  await step("depth: the terminal links to it; a position's levels, room and controls show (watch mode on a phone, stop to entry and close on a desktop); leverage choices follow our markets", async () => {
    // The exchanges' sockets are out of reach here, so this checks what needs no live book: the position panel runs on
    // the chain and the oracle, the planning figures on the markets' bands.
    const btc = addresses.markets.find((m) => m.symbol === "BTC-USD").marketId;
    const position = () => read(addresses.engine, "PerpEngine", "getPosition", [UI_TRADER.address, btc]);
    await page.goto(`${WEB_URL}/trade/?market=BTC-USD`);
    await page.getByRole("heading", { name: "Trade BTC-USD" }).waitFor({ state: "attached", timeout: 20_000 });
    await ensureWallet();
    // A fresh 10x long: an earlier section may have left a BTC-USD position at another leverage.
    if ((await position()).size !== 0n) {
      await t("tab-positions").click();
      await t("position-BTC-USD").getByTestId("close-position").click();
      await t("close-confirm").click();
      await waitPosition("BTC-USD", false, 45_000);
    }
    await page.getByRole("group", { name: "Quantity entered as" }).getByRole("button", { name: "Margin", exact: true }).click();
    await t("ticket-qty").fill("50");
    await page.getByRole("button", { name: "10x", exact: true }).click();
    await submitTicket();
    await waitFilled();
    await waitPosition("BTC-USD");
    // The positions table has the same exits: Close half, and presets in the stop editor (−50% of margin is a fall of
    // half the margin's share of the size: 5% at 10x).
    const row = t("position-BTC-USD");
    await row.getByTestId("close-half").waitFor({ timeout: 5_000 });
    await row.getByTestId("edit-sl").click();
    await row.getByTestId("sl-edit-preset-50").click();
    const level = Number((await row.getByTestId("input-sl").inputValue()).replace(/,/g, ""));
    const held = await position();
    const wantRatio = 1 - (0.5 * Number(held.margin)) / Number(held.size);
    if (Math.abs(level / (Number(held.entryPrice) / 1e18) - wantRatio) > 0.001) throw new Error(`the −50% stop preset filled ${level} for an entry of ${Number(held.entryPrice) / 1e18} at ${Number(held.size) / Number(held.margin)}x`);
    await row.getByRole("button", { name: "Cancel editing" }).click();
    await t("open-depth").click();
    await page.waitForURL(/\/depth\/?\?(.*&)?market=BTC-USD/, { timeout: 15_000 });
    const card = t("depth-positions").getByTestId("depth-position-BTC-USD");
    await card.waitFor({ timeout: 20_000 });
    if ((await page.getByRole("group", { name: "Market" }).getByRole("button", { name: "Bitcoin", exact: true }).getAttribute("aria-pressed")) !== "true") {
      throw new Error("the link from BTC-USD did not open Bitcoin's books");
    }
    await card.getByText(/Long 10x/).waitFor({ timeout: 5_000 });
    await card.getByText(/bp of room/).waitFor({ timeout: 20_000 });
    const before = (await card.innerText()).replace(/\s+/g, " ");

    // Watching the account on a phone: the same levels, read-only, and nothing wider than the screen.
    const { page: phone, context } = await newPage(browser, { viewport: { width: 390, height: 844 }, wallet: false });
    try {
      await phone.goto(`${WEB_URL}/depth/?market=BTC-USD&account=${UI_TRADER.address}`);
      const watched = phone.getByTestId("depth-position-BTC-USD");
      await watched.waitFor({ timeout: 20_000 });
      await phone.getByTestId("depth-positions").getByText(/watching/).waitFor({ timeout: 5_000 });
      if ((await watched.getByTestId("depth-close").count()) > 0) throw new Error("close offered while watching another account");
      await phone.getByTestId("depth-stats").waitFor({ timeout: 5_000 });
      const [scroll, inner] = await phone.evaluate(() => [document.documentElement.scrollWidth, window.innerWidth]);
      if (scroll > inner + 1) throw new Error(`horizontal overflow on a phone: ${scroll} > ${inner}`);
      await phone.screenshot({ path: shotPath("m-depth"), fullPage: true });
    } finally {
      await context.close();
    }

    // The market moves the long's way: the stop goes to the entry in one click, then the position closes from here.
    const opened = await position();
    await fetch(`${KRAKEN_URL}/control/move?feed=BTC&pct=0.4`);
    const stopToEntry = card.getByTestId("depth-stop-entry");
    for (let i = 0; !(await stopToEntry.isEnabled()); i += 1) {
      if (i > 60) throw new Error("Stop to entry stayed off after the price moved the long's way");
      await sleep(500);
    }
    await stopToEntry.click();
    let stopped = opened;
    for (let i = 0; stopped.slOrderId === 0n; i += 1) {
      if (i > 60) throw new Error("no stop-loss after Stop to entry");
      await sleep(500);
      stopped = await position();
    }
    const stopOrder = await read(addresses.engine, "PerpEngine", "getOrder", [stopped.slOrderId]);
    if (stopOrder.triggerPrice !== stopped.entryPrice) throw new Error(`the stop is at ${stopOrder.triggerPrice}, the entry at ${stopped.entryPrice}`);
    await card.getByText(/Stop-loss/).waitFor({ timeout: 5_000 });
    await shot(page, "31-depth");
    await card.getByTestId("depth-close").click();
    for (let i = 0; (await position()).size !== 0n; i += 1) {
      if (i > 90) throw new Error("the close from the depth view did not close the position");
      await sleep(500);
    }
    await card.waitFor({ state: "detached", timeout: 20_000 });

    // Planning: the leverage choices follow our markets' current caps, and the liquidation distance reads off them.
    const leverage = page.getByRole("group", { name: "Leverage to plan for" });
    await leverage.getByRole("button", { name: "1000x", exact: true }).waitFor({ timeout: 20_000 });
    await leverage.getByRole("button", { name: "1000x", exact: true }).click();
    // 1000x long: the 90% band loses it all on a 9 bp move.
    await t("depth-liq").getByText("9.0 bp").waitFor({ timeout: 5_000 });
    await page.getByRole("group", { name: "Side" }).getByRole("button", { name: "Short", exact: true }).click();
    await t("depth-liq").getByText(/short/).waitFor({ timeout: 5_000 });
    const choices = await leverage.getByRole("button").allInnerTexts();
    // BTC Turbo opens at 2000x at launch: nothing above it is offered.
    if (choices.includes("5000x") || !choices.includes("2000x")) throw new Error(`leverage choices on Bitcoin: ${choices.join(", ")}`);
    await page.getByRole("group", { name: "Market" }).getByRole("button", { name: "Euro", exact: true }).click();
    await page.getByText(/Coinbase lists no EUR\/USD book/).waitFor({ timeout: 5_000 });
    const euro = await leverage.getByRole("button").allInnerTexts();
    // Euro Turbo goes to 5000x.
    if (!euro.includes("5000x")) throw new Error(`leverage choices on the euro: ${euro.join(", ")}`);
    await t("depth-ours").getByText("EUR-USD-TURBO").waitFor({ timeout: 10_000 });
    return `${before.slice(0, 140)}; stop moved to the entry and closed from the depth view; Bitcoin ${choices.join("/")}, euro up to ${euro[euro.length - 1]}`;
  });

  await step("depth on a phone: the venues and our markets read as two-line cards with no sideways scroll; tables again from 640 px", async () => {
    const notes = [];
    for (const width of [390, 768]) {
      const { page: p, context } = await newPage(browser, { viewport: { width, height: 900 }, wallet: false });
      const venues = await routeVenues(context);
      try {
        await p.goto(`${WEB_URL}/depth/?market=BTC-USD`);
        await p.getByTestId("depth-ours-BTC-USD").waitFor({ timeout: 20_000 });
        // The venues' quotes arrive (from the mock), so the rows hold real figures, not dashes.
        await p.getByTestId("depth-venue-kraken").getByText(/\d{2,3},\d{3}\.\d/).first().waitFor({ timeout: 15_000 });
        const tables = await p.evaluate(() =>
          ["depth-venues", "depth-ours"].map((id) => {
            const table = document.querySelector(`[data-testid="${id}"] table`);
            const scroller = table.parentElement;
            // Lines in a row: the cells' tops, closer than half a line counted as one.
            const lines = [...table.querySelectorAll("tbody tr")].map((tr) => {
              const tops = [...tr.children].map((td) => td.getBoundingClientRect()).filter((r) => r.height > 0).map((r) => r.top).sort((a, b) => a - b);
              let n = 0;
              let last = -Infinity;
              for (const top of tops) {
                if (top - last > 8) n += 1;
                if (top - last > 8) last = top;
              }
              return n;
            });
            const labelled = table.querySelector("tbody td[data-label]");
            return { id, lines, head: getComputedStyle(table.querySelector("thead")).display, sideways: scroller.scrollWidth - scroller.clientWidth, label: getComputedStyle(labelled, "::before").content };
          }),
        );
        const [scroll, inner] = await p.evaluate(() => [document.documentElement.scrollWidth, window.innerWidth]);
        if (scroll > inner + 1) throw new Error(`${width}px: the page scrolls sideways (${scroll} > ${inner})`);
        for (const t of tables) {
          if (t.lines.length === 0) throw new Error(`${width}px ${t.id}: no rows`);
          if (width < 640) {
            if (t.head !== "none") throw new Error(`${width}px ${t.id}: the column heads still show`);
            if (t.lines.some((n) => n !== 2)) throw new Error(`${width}px ${t.id}: rows of ${t.lines.join(", ")} lines, not two`);
            if (t.sideways > 1) throw new Error(`${width}px ${t.id}: scrolls sideways by ${t.sideways}px`);
            if (!/[A-Za-z]/.test(t.label)) throw new Error(`${width}px ${t.id}: the second line's figures carry no labels (${t.label})`);
          } else if (t.head === "none" || t.lines.some((n) => n !== 1)) throw new Error(`${width}px ${t.id}: not a table (head ${t.head}, lines ${t.lines.join(", ")})`);
        }
        await p.screenshot({ path: shotPath(`m-depth-cards-${width}`), fullPage: true });
        notes.push(`${width}px: ${tables.map((t) => `${t.id} ${t.lines.length} rows x ${t.lines[0]} line${t.lines[0] === 1 ? "" : "s"}`).join(", ")}`);
      } finally {
        venues.stop();
        await context.close();
      }
    }
    return notes.join("; ");
  });

  await step("chart: with the exchanges out of reach the oracle's median line and its caption stay hidden", async () => {
    // The rest of the run cannot reach the exchanges either: this is the state every other step sees.
    await page.goto(`${WEB_URL}/trade/?market=BTC-USD`);
    await t("chart-canvas").waitFor({ timeout: 20_000 });
    await page.waitForTimeout(8_000);
    const caption = t("chart-caption");
    if ((await caption.getAttribute("data-median")) !== "off") throw new Error("the median line shows with no exchange feed");
    if ((await t("chart-median-caption").count()) !== 0) throw new Error("the median line's caption shows with no exchange feed");
    const text = (await caption.innerText()).replace(/\s+/g, " ");
    if (!/fill at the oracle's price: the median of Coinbase, Kraken and Bitstamp\./.test(text)) throw new Error(`caption: ${text}`);
    return text;
  });

  await step("chart: with the venues' tickers the oracle's median is a line over the candles, named in the caption, gone when they go", async () => {
    const { page: p, context } = await newPage(browser, { viewport: { width: 1440, height: 900 }, wallet: false });
    const venues = await routeVenues(context);
    try {
      await p.goto(`${WEB_URL}/trade/?market=BTC-USD`);
      const caption = p.getByTestId("chart-median-caption");
      await caption.waitFor({ timeout: 20_000 });
      const said = (await caption.innerText()).replace(/\s+/g, " ");
      if (!/median of Coinbase, Kraken and Bitstamp from their live tickers, once a second since you opened this page/.test(said)) throw new Error(`caption: ${said}`);
      const price = Number((await p.getByTestId("market-price").innerText()).replace(/[^0-9.]/g, ""));
      // The line has a point on the candles: hovering the latest candle puts its median in the legend.
      const box = await p.getByTestId("chart-canvas").boundingBox();
      let median = null;
      for (let f = 0.97; f > 0.6 && median === null; f -= 0.005) {
        await p.mouse.move(box.x + box.width * f, box.y + box.height * 0.5);
        await p.waitForTimeout(40);
        const legend = await p.locator('[data-testid="chart-canvas"]').locator("xpath=../..").innerText().catch(() => "");
        const m = legend.match(/Median\s+([\d,]+\.\d+)/);
        if (m) median = Number(m[1].replace(/,/g, ""));
      }
      if (median === null) throw new Error("no median in the legend over the latest candle");
      if (Math.abs(median / price - 1) > 0.002) throw new Error(`median ${median} is far from the price ${price}`);
      await p.mouse.move(box.x - 40, box.y - 40);
      // A one-minute chart keeps the line (the same closes, one per minute).
      await p.getByRole("group", { name: "Candle interval" }).getByRole("button", { name: "1m", exact: true }).click();
      await p.waitForTimeout(1_500);
      if ((await p.getByTestId("chart-caption").getAttribute("data-median")) !== "live") throw new Error("the line went with the interval change");
      // The euro: Kraken and Bitstamp, as the oracle prices it.
      await p.goto(`${WEB_URL}/trade/?market=EUR-USD`);
      await p.getByTestId("chart-median-caption").getByText(/median of Kraken and Bitstamp from/).waitFor({ timeout: 20_000 });
      await p.screenshot({ path: shotPath("33-median-line") });
      // The exchanges go away: the line and its caption go within a few seconds, and the plain caption is back.
      venues.stop();
      await p.getByTestId("chart-median-caption").waitFor({ state: "detached", timeout: 15_000 });
      if ((await p.getByTestId("chart-caption").getAttribute("data-median")) !== "off") throw new Error("the line stayed after the feeds went");
      await p.getByTestId("chart-caption").getByText(/the median of Kraken and Bitstamp\./).waitFor({ timeout: 5_000 });
      const frames = venues.frames();
      return `BTC median ${median} vs price ${price}; frames ${JSON.stringify(frames)}`;
    } finally {
      venues.stop();
      await context.close();
    }
  });

  await step("chart wall on a phone: charts stack one under another", async () => {
    const { page: phone, context } = await newPage(browser, { viewport: { width: 390, height: 844 } });
    try {
      await phone.goto(`${WEB_URL}/charts/`);
      await phone.getByTestId("wall-layout-4").click();
      await phone.getByTestId("wall-cell-3").waitFor({ timeout: 20_000 });
      const boxes = await phone.locator('[data-testid^="wall-cell-"]').evaluateAll((els) => els.map((e) => e.getBoundingClientRect()).map((r) => [Math.round(r.left), Math.round(r.width)]));
      if (new Set(boxes.map((b) => b[0])).size !== 1) throw new Error(`charts are not stacked: ${JSON.stringify(boxes)}`);
      const [scroll, inner] = await phone.evaluate(() => [document.documentElement.scrollWidth, window.innerWidth]);
      if (scroll > inner + 1) throw new Error(`horizontal overflow: ${scroll} > ${inner}`);
      await phone.screenshot({ path: shotPath("m-chart-wall"), fullPage: true });
    } finally {
      await context.close();
    }
  });
}

// Screenshots land next to the run's others (e2e/out/shots).
function shotPath(name) {
  return new URL(`../out/shots/${name}.png`, import.meta.url).pathname;
}
