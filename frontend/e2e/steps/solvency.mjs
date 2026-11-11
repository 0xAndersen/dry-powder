// Solvency (/solvency/): the public page that says whether the vault can pay every winner, opened with no wallet.
// A known position is opened first (a fresh account, a keeper-filled limit order). Then everything the page shows is
// checked against the chain at the block the page says it read: the vault assets, the open interest, the known
// position's worst case and its market side's, and the whole report against the file the keeper's snapshot command
// (keeper/src/solvency.mjs) writes for the same block. The links from the House page, the footer and the Status sheet are
// followed, and a phone gets no horizontal scroll.
import { spawnSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { maxUint256, parseEther } from "viem";
import { ADDRESSES_FILE, HERE, account, walletClient } from "../lib.mjs";

export const section = "solvency";

const USDC = 1_000_000n;
/** USDC micro-units as the page writes them: thousands separators, two decimals, truncated. */
const fmt = (v) => (Number(v / 10_000n) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** Every figure the checks need, read from the page in one go so that all of them come from the same render. */
const capture = (page, symbol) =>
  page.evaluate((symbol) => {
    const q = (id) => document.querySelector(`[data-testid="${id}"]`);
    const h = q("solvency-headline");
    const row = q(`solvency-market-${symbol}`);
    const pos = q(`solvency-position-${symbol}`);
    return {
      block: h?.dataset.block ?? null,
      verdict: h?.dataset.verdict ?? null,
      coverageBps: h?.dataset.coverageBps ?? null,
      netCoverageBps: h?.dataset.netCoverageBps ?? null,
      assets: q("solvency-assets")?.dataset.value ?? null,
      assetsText: q("solvency-assets")?.textContent ?? "",
      worst: q("solvency-worst")?.dataset.value ?? null,
      worstNet: q("solvency-worst-net")?.dataset.value ?? null,
      oi: q("solvency-total-oi")?.dataset.value ?? null,
      oiText: q("solvency-total-oi")?.textContent ?? "",
      exposure: q("solvency-total-exposure")?.dataset.value ?? null,
      escrow: q("solvency-order-escrow")?.dataset.value ?? null,
      longMargin: row?.dataset.longMargin ?? null,
      longCap: row?.dataset.longCap ?? null,
      shortCap: row?.dataset.shortCap ?? null,
      marketWorstNet: row?.dataset.worstNet ?? null,
      positionCap: pos?.dataset.cap ?? null,
      positionMargin: pos?.dataset.margin ?? null,
    };
  }, symbol);

export default async function solvency({ step, shot, addresses, pub, browser, newPage, WEB_URL, RPC_URL, DEPLOYER, artifact, sleep }) {
  const engineAbi = artifact("PerpEngine").abi;
  const lensAbi = artifact("EngineLens").abi;
  const vaultAbi = artifact("HouseVault").abi;
  const usdcAbi = artifact("TestUSDC").abi;
  // An account nothing else uses (stack.mjs unlocks the first max(10, traders + 5) + 3; this one signs locally).
  const trader = account(60);
  const symbol = "SOL-USD";
  const id = addresses.markets.find((m) => m.symbol === symbol).marketId;
  let known = null;
  let p = null;
  let context = null;
  let problems = [];

  await step("solvency: a known position, 50 of margin at 10x long SOL-USD from a fresh account, filled by the keeper", async () => {
    const send = async (pending) => {
      const receipt = await pub.waitForTransactionReceipt({ hash: await pending });
      if (receipt.status !== "success") throw new Error(`transaction ${receipt.transactionHash} reverted`);
    };
    const w = walletClient(trader);
    await send(walletClient(DEPLOYER).sendTransaction({ to: trader.address, value: parseEther("10") }));
    await send(w.writeContract({ address: addresses.usdc, abi: usdcAbi, functionName: "mint", args: [trader.address, 1_000n * USDC] }));
    await send(w.writeContract({ address: addresses.usdc, abi: usdcAbi, functionName: "approve", args: [addresses.engine, maxUint256] }));
    const markets = await pub.readContract({ address: addresses.lens, abi: lensAbi, functionName: "getMarkets" });
    const view = markets.find((m) => m.id.toLowerCase() === id.toLowerCase());
    const ask = view.price.ask > 0n ? view.price.ask : view.price.mid;
    const margin = 50n * USDC;
    const fromBlock = await pub.getBlockNumber();
    // A long fills at or below its trigger: 2% above the ask is a market order the keeper fills at the next price.
    await send(
      w.writeContract({
        address: addresses.engine,
        abi: engineAbi,
        functionName: "createLimitOrder",
        args: [{ priceId: id, isLong: true, margin, size: margin * 10n, triggerPrice: (ask * 102n) / 100n, takeProfit: 0n, stopLoss: 0n, stopEntry: false }],
      }),
    );
    // Against a stack that has run this before, the fill adds to the account's position instead of opening one.
    for (let i = 0; !known; i += 1) {
      const [filled] = (
        await Promise.all(
          ["PositionOpened", "PositionIncreased"].map((eventName) => pub.getContractEvents({ address: addresses.engine, abi: engineAbi, eventName, args: { trader: trader.address }, fromBlock })),
        )
      ).flat();
      if (filled) known = { margin: filled.args.newMargin ?? filled.args.margin, key: filled.args.key, block: filled.blockNumber };
      else if (i === 90) throw new Error("the keeper did not fill the order within 45 s");
      else await sleep(500);
    }
    return `account ${trader.address}, position opened at block ${known.block}`;
  });

  await step("solvency: with no wallet the page's vault assets, open interest and the known position's worst case match the chain at the block it read", async () => {
    if (!known) throw new Error("no known position: the step before failed");
    ({ page: p, context, problems } = await newPage(browser, { wallet: false }));
    await p.goto(`${WEB_URL}/solvency/?account=${trader.address}`);
    await p.getByTestId("solvency-headline").waitFor({ timeout: 30_000 });
    await p.getByTestId(`solvency-position-${symbol}`).waitFor({ timeout: 30_000 });
    const s = await capture(p, symbol);
    const blockNumber = BigInt(s.block);
    if (blockNumber < known.block) throw new Error(`the page read block ${blockNumber}, before the fill at ${known.block}`);
    const at = { blockNumber };
    const [assets, oi, multiple, position, mkt, count] = await Promise.all([
      pub.readContract({ address: addresses.vault, abi: vaultAbi, functionName: "totalHouseBalance", ...at }),
      pub.readContract({ address: addresses.engine, abi: engineAbi, functionName: "totalOpenInterest", ...at }),
      pub.readContract({ address: addresses.engine, abi: engineAbi, functionName: "maxProfitMultiple", ...at }),
      pub.readContract({ address: addresses.engine, abi: engineAbi, functionName: "getPosition", args: [trader.address, id], ...at }),
      pub.readContract({ address: addresses.engine, abi: engineAbi, functionName: "getMarket", args: [id], ...at }),
      pub.readContract({ address: addresses.engine, abi: engineAbi, functionName: "positionCount", ...at }),
    ]);
    if (s.assets !== String(assets)) throw new Error(`vault assets: the page shows ${s.assets}, HouseVault.totalHouseBalance() is ${assets} at block ${blockNumber}`);
    if (!s.assetsText.includes(fmt(assets))) throw new Error(`the headline reads "${s.assetsText}", not ${fmt(assets)}`);
    if (s.oi !== String(oi)) throw new Error(`open interest: the page shows ${s.oi}, PerpEngine.totalOpenInterest() is ${oi}`);
    if (!s.oiText.includes(fmt(oi))) throw new Error(`open interest reads "${s.oiText}", not ${fmt(oi)}`);
    // The known position: it can win at most 10x its margin.
    if (position.margin !== known.margin) throw new Error(`the position's margin is ${position.margin} on-chain, ${known.margin} when opened`);
    if (s.positionMargin !== String(position.margin) || s.positionCap !== String(position.margin * multiple)) {
      throw new Error(`the position's worst case reads ${s.positionCap} on ${s.positionMargin} of margin; ${position.margin * multiple} on ${position.margin} was expected`);
    }
    // Its market's longs: 10x their margin sum, which is the sum over every long position in the market.
    const views = await pub.readContract({ address: addresses.lens, abi: lensAbi, functionName: "getPositions", args: [0n, count], ...at });
    const longs = views.filter((v) => v.position.priceId.toLowerCase() === id.toLowerCase() && v.position.isLong);
    const sum = longs.reduce((acc, v) => acc + v.position.margin, 0n);
    if (!longs.some((v) => v.key === known.key)) throw new Error("the known position is not among the market's longs");
    if (sum !== mkt.longMargin) throw new Error(`the longs' margins add up to ${sum}, Market.longMargin is ${mkt.longMargin}`);
    if (s.longMargin !== String(mkt.longMargin) || s.longCap !== String(mkt.longMargin * multiple)) {
      throw new Error(`${symbol} longs can win ${s.longCap} on ${s.longMargin} per the page; ${mkt.longMargin * multiple} on ${mkt.longMargin} on-chain`);
    }
    if (BigInt(s.worst) < BigInt(s.longCap) + BigInt(s.shortCap)) throw new Error("the total worst case is below the market's own");
    const coverage = BigInt(s.worst) > 0n ? (assets * 10_000n) / BigInt(s.worst) : null;
    if (s.coverageBps !== (coverage === null ? "" : String(coverage))) throw new Error(`coverage reads ${s.coverageBps} bps, assets / worst case gives ${coverage}`);
    await shot(p, "50-solvency");
    return `block ${blockNumber}: ${s.verdict}, assets ${fmt(assets)}, open interest ${fmt(oi)}; the position's ${fmt(position.margin)} of margin can win ${fmt(position.margin * multiple)}; ${longs.length} long${longs.length === 1 ? "" : "s"} in ${symbol} can win ${fmt(mkt.longMargin * multiple)}`;
  });

  await step("solvency: the keeper's snapshot command (keeper/src/solvency.mjs) writes the same figures for the page's block", async () => {
    if (!p) throw new Error("the page is not open: the step before failed");
    // A fresh read, so the block is recent (anvil keeps the last 200 states).
    const before = Number(await p.getByTestId("solvency-headline").getAttribute("data-block"));
    for (let i = 0; Number(await p.getByTestId("solvency-headline").getAttribute("data-block")) === before; i += 1) {
      if (i === 60) throw new Error("the page did not read a new block within 30 s");
      await sleep(500);
    }
    const s = await capture(p, symbol);
    // The command the keeper workflow runs, pinned to the page's block; the file lands in e2e/out/ (a CI artifact).
    const file = join(HERE, "out", "solvency.json");
    rmSync(file, { force: true });
    const run = spawnSync(process.execPath, [fileURLToPath(new URL("../../../keeper/src/solvency.mjs", import.meta.url))], {
      env: { ...process.env, DEPLOYMENT: ADDRESSES_FILE, RPC_URL, CHAIN_ID: "31337", SOLVENCY_FILE: file, BLOCK: s.block, MAX_SECONDS: "60" },
      encoding: "utf8",
      timeout: 90_000,
    });
    if (run.status !== 0) throw new Error(`keeper/src/solvency.mjs exited ${run.status}: ${(run.stderr || run.stdout || "").trim().slice(-400)}`);
    const doc = JSON.parse(readFileSync(file, "utf8"));
    const market = doc.markets.find((m) => m.symbol === symbol);
    const pairs = [
      ["block", s.block, String(doc.block)],
      ["engine", addresses.engine.toLowerCase(), doc.engine],
      ["verdict", s.verdict, doc.verdict],
      ["coverage", s.coverageBps, doc.coverageBps ?? ""],
      ["net coverage", s.netCoverageBps, doc.netCoverageBps ?? ""],
      ["assets", s.assets, doc.assets],
      ["worst case", s.worst, doc.worstNoOffsets],
      ["worst case at one price", s.worstNet, doc.worstNet],
      ["open interest", s.oi, doc.exposure.totalOpenInterest],
      ["exposure", s.exposure, doc.exposure.totalExposure],
      ["order escrow", s.escrow, doc.reserved.orderEscrow],
      [`${symbol} longs can win`, s.longCap, market?.longCap],
      [`${symbol} at one price`, s.marketWorstNet, market?.worstNet],
    ];
    const off = pairs.filter(([, page, snap]) => page !== snap);
    if (off.length > 0) throw new Error(off.map(([name, page, snap]) => `${name}: page ${page}, snapshot ${snap}`).join("; "));
    if (doc.exposure.exposureSum !== doc.exposure.totalExposure) throw new Error(`the markets' exposure adds up to ${doc.exposure.exposureSum}, PerpEngine.totalExposure() is ${doc.exposure.totalExposure}`);
    if (BigInt(doc.reserved.engineBalance) < BigInt(doc.reserved.engineBooks)) throw new Error(`the engine holds ${doc.reserved.engineBalance}, less than its books (${doc.reserved.engineBooks})`);
    const open = doc.markets.filter((m) => BigInt(m.longOi) + BigInt(m.shortOi) > 0n).length;
    return `block ${s.block}: ${pairs.length} figures agree (${open} markets with positions, ${doc.reserved.ordersRead} open orders) -> e2e/out/solvency.json`;
  });

  await step("solvency: linked from the House page, the footer and the Status sheet; no horizontal scroll on a phone", async () => {
    if (!p) throw new Error("the page is not open: the step before failed");
    try {
      await p.goto(`${WEB_URL}/house/`);
      await p.getByTestId("house-solvency-link").click();
      await p.waitForURL(/\/solvency\/?(\?|$)/, { timeout: 10_000 });
      await p.getByTestId("solvency-headline").waitFor({ timeout: 30_000 });
      await p.goto(`${WEB_URL}/markets/`);
      await p.getByTestId("footer-solvency").click();
      await p.waitForURL(/\/solvency\/?(\?|$)/, { timeout: 10_000 });
      await p.goto(`${WEB_URL}/trade/`);
      await p.getByTestId("network-status").click();
      await p.getByTestId("status-solvency-link").click();
      await p.waitForURL(/\/solvency\/?(\?|$)/, { timeout: 10_000 });
      await p.getByTestId("solvency-headline").waitFor({ timeout: 30_000 });
      const errors = problems.filter((x) => x.startsWith("pageerror"));
      if (errors.length > 0) throw new Error(errors.slice(0, 3).join(" / "));
    } finally {
      await context?.close();
    }
    const { page: phone, context: small } = await newPage(browser, { viewport: { width: 360, height: 800 }, wallet: false });
    try {
      await phone.goto(`${WEB_URL}/solvency/?account=${trader.address}`);
      await phone.getByTestId(`solvency-position-${symbol}`).waitFor({ timeout: 30_000 });
      await phone.getByTestId("solvency-check").locator("summary").click();
      const [scroll, inner] = await phone.evaluate(() => [document.documentElement.scrollWidth, window.innerWidth]);
      await shot(phone, "m-360-solvency");
      if (scroll > inner + 1) throw new Error(`horizontal overflow at 360px: ${scroll} > ${inner}`);
    } finally {
      await small.close();
    }
  });
}
