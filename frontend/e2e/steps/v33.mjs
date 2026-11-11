// Protocol v3.3 end to end: BTC Turbo at 5000x from Simple mode, once the owner opens the top bands (the deploy lists
// the 3000x and 5000x bands closed and opens BTC Turbo at 2000x). The sheet says the band's terms in one line, the
// position stores them on-chain (liquidation at an 80% loss, 42% of a win to the house, held 10 s), the lens prices
// its liquidation at 80%, and it ends either liquidated there by the keeper or cashed out once its hold is over. Then
// the keeper's own guardian calls (keeper/src/guard.mjs) arm and clear BTC Turbo's cap on the deployed engine.
import { walletScript } from "../browser.mjs";
import { BOT, account, walletClient } from "../lib.mjs";
import { GUARD_ABI, guardCalls } from "../../../keeper/src/guard.mjs";

export const section = "v33";

const BPS = 10_000n;
const USDC = 1_000_000n;

export default async function run({ step, shot, addresses, pub, browser, WEB_URL, DEPLOYER, artifact, sleep }) {
  const turbo = addresses.markets.find((m) => m.symbol === "BTC-USD-TURBO");
  if (!turbo || !Array.isArray(turbo.turbo)) return; // a deployment from before v3.3

  // stack.mjs unlocks one account past the v3.2 step's three for this step.
  const traders = Number(process.env.TRADERS ?? 12);
  const free = Math.max(10, traders + 5);
  const engineAbi = artifact("PerpEngine").abi;
  const lensAbi = artifact("EngineLens").abi;
  const events = (eventName, args, fromBlock) => pub.getContractEvents({ address: addresses.engine, abi: engineAbi, eventName, args, fromBlock });
  const waitEvent = async (eventName, args, fromBlock, timeout = 45_000) => {
    for (const started = Date.now(); Date.now() - started < timeout; await sleep(500)) {
      const [hit] = await events(eventName, args, fromBlock);
      if (hit) return hit;
    }
    throw new Error(`no ${eventName} event within ${timeout / 1000}s`);
  };
  /** A read at `blockNumber` (anvil keeps the last 200 states): a 5000x position can be liquidated a tick after it opens. */
  const readAt = (address, abi, functionName, args, blockNumber) => pub.readContract({ address, abi, functionName, args, blockNumber });

  await step("v3.3 bands: the owner opens BTC Turbo's top bands; 5000x from Simple says its terms and stores 80%, 42%, 10 s", async () => {
    // The deploy lists the 3000x and 5000x bands closed (BTC Turbo opens at 2000x); the owner opens them with the call
    // Deploy.s.sol documents, once the live keeper acts within 0.5 s, the price noise stays at or below 0.5 bp and the
    // guard has armed and cleared.
    const market = await pub.readContract({ address: addresses.engine, abi: engineAbi, functionName: "getMarket", args: [turbo.marketId] });
    if (market.maxLeverage < 5000) {
      if (market.maxLeverage !== 2000) throw new Error(`BTC Turbo opens at ${market.maxLeverage}x, expected 2000x with its top bands closed`);
      const hash = await walletClient(DEPLOYER).writeContract({ address: addresses.engine, abi: engineAbi, functionName: "setMarket", args: [turbo.marketId, true, 5000, market.maxOiPerSide, market.skewScale] });
      const receipt = await pub.waitForTransactionReceipt({ hash });
      if (receipt.status !== "success") throw new Error("opening the 5000x band reverted");
    }
    const who = account(free + 3).address;
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    await context.addInitScript(walletScript(who));
    const p = await context.newPage();
    try {
      await p.goto(`${WEB_URL}/simple/`);
      await p.getByTestId("mode-chooser").waitFor({ timeout: 20_000 });
      await p.getByTestId("choose-simple").click();
      await p.getByTestId("simple-tiles").waitFor({ timeout: 20_000 });
      await p.getByRole("button", { name: "Connect wallet", exact: true }).first().click();
      await p.getByRole("button", { name: /0x[0-9a-fA-F]{4}…/ }).waitFor({ timeout: 10_000 });
      await p.getByRole("group", { name: "Show" }).getByRole("button", { name: "Turbo", exact: true }).click();
      await p.getByTestId("simple-tile-BTC-USD-TURBO").click();
      await p.getByTestId("simple-trade").waitFor({ timeout: 5_000 });
      await p.getByTestId("simple-up").click();
      if ((await p.getByTestId("simple-get-practice").count()) > 0) {
        await p.getByTestId("simple-get-practice").click();
        await p.getByTestId("simple-place").waitFor({ timeout: 30_000 });
      }
      // The presets reach the market's 5000x; up to 1000x no band line, above it the band's terms.
      await p.getByTestId("simple-lev-200").click();
      if ((await p.getByTestId("simple-band-terms").count()) > 0) throw new Error("a band line at 200x");
      await p.getByTestId("simple-lev-5000").click();
      const line = (await p.getByTestId("simple-band-terms").innerText()).trim();
      const want = "At 5000x you are liquidated after a 0.016% move against you, and the house keeps 42% of a win. Held at least 10 seconds.";
      if (line !== want) throw new Error(`the band line reads "${line}"`);
      const fee = await p.getByTestId("simple-turbo-fee").innerText();
      if (!/Only if you win: 42(\.0+)?% of profit/.test(fee)) throw new Error(`fee line reads: ${fee}`);
      await shot(p, "47-turbo-5000x-band");

      const fromBlock = await pub.getBlockNumber();
      await p.getByTestId("simple-place").click();
      const opened = await waitEvent("PositionOpened", { trader: who }, fromBlock, 60_000);
      if (opened.args.priceId.toLowerCase() !== turbo.marketId.toLowerCase()) throw new Error(`opened on ${opened.args.priceId}`);
      const at = opened.blockNumber;
      const pos = await readAt(addresses.engine, engineAbi, "getPosition", [who, turbo.marketId], at);
      if (pos.margin !== 50n * USDC || pos.size !== 250_000n * USDC) throw new Error(`position is ${pos.margin}/${pos.size}, expected 50 at 5000x`);
      if (pos.liquidationThresholdBps !== 8000 || pos.profitShareBps !== 4200 || pos.minHold !== 10) {
        throw new Error(`stored terms ${pos.liquidationThresholdBps} / ${pos.profitShareBps} / ${pos.minHold}, expected 8000 / 4200 / 10`);
      }
      // The lens liquidates it at 80% of its margin: 40 of 50 on 250,000 is a 0.016% move.
      const entry = pos.entryPrice;
      const [, , liq] = await readAt(addresses.lens, lensAbi, "getPositionState", [opened.args.key, entry], at);
      const room = (pos.margin * 8000n) / BPS;
      const want18 = (entry * (pos.size - room) + pos.size - 1n) / pos.size;
      if (liq !== want18) throw new Error(`lens liquidation price ${liq}, expected ${want18}`);

      // Then it ends: liquidated at its 80% threshold, or cashed out once its 10 s hold is over.
      const card = p.getByTestId("simple-position-BTC-USD-TURBO");
      const until = Number(pos.openedAt) + 10;
      for (let i = 0; i < 60; i += 1) {
        if ((await events("PositionLiquidated", { trader: who }, fromBlock)).length > 0) break;
        const now = Number((await pub.getBlock()).timestamp);
        if (now >= until && (await card.count()) > 0) {
          await card.getByTestId("simple-cash-out").click().catch(() => {});
          break;
        }
        await sleep(500);
      }
      for (let i = 0; i < 90; i += 1) {
        const left = await pub.readContract({ address: addresses.engine, abi: engineAbi, functionName: "getPosition", args: [who, turbo.marketId] });
        if (left.trader === "0x0000000000000000000000000000000000000000") break;
        if (i === 89) throw new Error("the 5000x position is still open after 45 s");
        await sleep(500);
      }
      const [liquidated] = await events("PositionLiquidated", { trader: who }, fromBlock);
      if (liquidated) {
        if (liquidated.args.price > liq) throw new Error(`liquidated at ${liquidated.args.price}, above its liquidation price ${liq}`);
        if (liquidated.args.margin !== pos.margin) throw new Error("the whole margin is forfeit on liquidation");
        return `account ${who}: 50 at 5000x up on BTC Turbo stored 80% / 42% / 10 s; liquidated at ${Number(liquidated.args.price / 10n ** 14n) / 1e4} (threshold ${Number(liq / 10n ** 14n) / 1e4})`;
      }
      const [closed] = await events("PositionClosed", { trader: who }, fromBlock);
      if (!closed) throw new Error("the position left without a close or a liquidation");
      const { pnl, fee: kept, payout } = closed.args;
      const expected = pnl > 0n ? (pnl * 4200n + BPS - 1n) / BPS : 0n;
      if (kept !== expected) throw new Error(`the house kept ${kept} of ${pnl}; 42% (${expected}) was expected`);
      if (payout !== pos.margin + pnl - kept) throw new Error(`paid ${payout}, expected ${pos.margin + pnl - kept}`);
      const closeBlock = await pub.getBlock({ blockNumber: closed.blockNumber });
      if (Number(closeBlock.timestamp) < until) throw new Error(`closed at ${closeBlock.timestamp}, inside its hold (until ${until})`);
      return `account ${who}: 50 at 5000x up on BTC Turbo stored 80% / 42% / 10 s; cashed out after the hold, result ${Number(pnl) / 1e6}, house kept ${Number(kept) / 1e6}`;
    } finally {
      await context.close();
    }
  });

  await step("v3.3 guard: the keeper's own guardian calls (guard.mjs) cap BTC Turbo at 1000x on the deployed engine, then clear it", async () => {
    // Sent from the keeper's key (the deploy makes it the guardian), encoded exactly as the keeper's guard encodes
    // them: arm until chainNow + 3000 (the guard's hold), clear. The keeper runs beside this with the same key, so a
    // nonce it takes in between is retried.
    const guardian = walletClient(BOT);
    const send = async (call) => {
      for (let i = 0; ; i += 1) {
        try {
          const hash = await guardian.writeContract({ address: addresses.engine, abi: GUARD_ABI, ...call });
          const receipt = await pub.waitForTransactionReceipt({ hash });
          if (receipt.status !== "success") throw new Error(`${call.functionName} reverted`);
          return receipt;
        } catch (e) {
          if (i < 3 && /nonce/i.test(String(e?.message ?? e))) continue;
          throw e;
        }
      }
    };
    const lensMarket = async () => (await pub.readContract({ address: addresses.lens, abi: lensAbi, functionName: "getMarkets" })).find((v) => v.market.symbol === "BTC-USD-TURBO");
    const chainNow = Number((await pub.getBlock()).timestamp);
    const armed = await send(guardCalls.arm(turbo.marketId, 1000, chainNow + 3000, chainNow));
    const capped = await lensMarket();
    const armedAt = Number((await pub.getBlock({ blockNumber: armed.blockNumber })).timestamp);
    if (capped.market.guardLeverage !== 1000 || Number(capped.maxLeverageNow) !== 1000) throw new Error(`after the arm the lens says ${capped.maxLeverageNow}x (guard ${capped.market.guardLeverage})`);
    const until = Number(capped.market.guardUntil);
    if (until < armedAt + 3000 - 2 || until > armedAt + 3000) throw new Error(`capped until ${until}, armed at ${armedAt}: not 3000 s`);
    const [setEvent] = await events("LeverageGuardSet", { priceId: turbo.marketId }, armed.blockNumber);
    if (!setEvent || setEvent.args.by.toLowerCase() !== BOT.address.toLowerCase() || setEvent.args.maxLeverage !== 1000) throw new Error("no LeverageGuardSet from the guardian");
    const cleared = await send(guardCalls.clear(turbo.marketId));
    const open = await lensMarket();
    if (open.market.guardLeverage !== 0 || Number(open.market.guardUntil) !== 0 || Number(open.maxLeverageNow) !== open.market.maxLeverage) {
      throw new Error(`after the clear the lens says ${open.maxLeverageNow}x of ${open.market.maxLeverage}x`);
    }
    return `armed at block ${armed.blockNumber} until ${until} (1000x), cleared at block ${cleared.blockNumber}; the lens back at ${open.market.maxLeverage}x`;
  });
}
