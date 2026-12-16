// The on-chain red-team bots for the validation harness. LOCAL CHAIN ONLY: these send transactions, so they must
// never point at a hosted network (the harness enforces a 127.0.0.1 RPC). They trade through the SAME keeper-order
// path the app uses — createLimitOrder with a marketable trigger to open, setTriggerOrder(Close) to close — and let
// the production keeper fill and liquidate, so the on-chain vault PnL is produced by the real engine for the same
// price path the keeper is pricing from the mock exchange.

import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..", "..");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const abiOf = (name, file = name) => JSON.parse(readFileSync(join(REPO, "contracts", "out", `${file}.sol`, `${name}.json`), "utf8")).abi;

const MNEMONIC = "test test test test test test test test test test test junk";
const usd = (n) => BigInt(Math.round(n * 1e6));

export async function runOnchainBots({ pub, createWalletClient, http, foundry, mnemonicToAccount, addresses, lensAbi, strategies, minutes, rpc }) {
  const engineAbi = abiOf("PerpEngine");
  const usdcAbi = abiOf("TestUSDC", "TestUSDC");
  const markets = await pub.readContract({ address: addresses.engineLens, abi: lensAbi, functionName: "getMarkets" });
  const turbo = markets.find((m) => m.market.symbol === "BTC-USD-TURBO") ?? markets.find((m) => Number(m.market.feeMode) === 1);
  if (!turbo) throw new Error("no Turbo market on the local deployment");
  const marketId = turbo.id;
  const maxLev = Number(turbo.maxLeverageNow);
  const wallet = (i) => createWalletClient({ chain: foundry, account: mnemonicToAccount(MNEMONIC, { addressIndex: i }), transport: http(rpc, { batch: false }) });

  // Use high account indices to avoid the UI/scripted traders (the stack reserves the low ones).
  let idx = 60;
  const stats = { notionalUsd: 0, trades: 0, liquidations: 0 };
  const deadline = Date.now() + minutes * 60_000;

  async function fund(w) {
    try {
      await w.writeContract({ address: addresses.usdc, abi: usdcAbi, functionName: "mint", args: [w.account.address, usd(500_000)], gas: 200_000n });
      await w.writeContract({ address: addresses.usdc, abi: usdcAbi, functionName: "approve", args: [addresses.engine, 2n ** 256n - 1n], gas: 80_000n });
      return true;
    } catch (e) {
      console.error("[validate] fund failed:", String(e?.shortMessage ?? e).slice(0, 120));
      return false;
    }
  }

  async function price() {
    const m = (await pub.readContract({ address: addresses.engineLens, abi: lensAbi, functionName: "getMarkets" })).find((x) => x.id === marketId);
    return { mid: Number(m.price.mid) / 1e18, hasPrice: m.hasPrice };
  }

  async function openOrder(w, isLong, marginUsd, leverage) {
    const { mid, hasPrice } = await price();
    if (!hasPrice || !(mid > 0)) return false;
    const sizeUsd = marginUsd * Math.min(leverage, maxLev);
    const triggerPrice = BigInt(Math.round(mid * (isLong ? 1.01 : 0.99) * 1e8)) * 10n ** 10n; // marketable
    try {
      await w.writeContract({
        address: addresses.engine, abi: engineAbi, functionName: "createLimitOrder",
        args: [{ priceId: marketId, isLong, margin: usd(marginUsd), size: usd(sizeUsd), triggerPrice, takeProfit: 0n, stopLoss: 0n, stopEntry: false }],
        gas: 1_200_000n,
      });
      stats.notionalUsd += sizeUsd;
      stats.trades += 1;
      return true;
    } catch (e) {
      return false;
    }
  }

  async function closeAll(w) {
    try {
      await w.writeContract({ address: addresses.engine, abi: engineAbi, functionName: "setTriggerOrder", args: [marketId, 3, 0n, 0n], gas: 600_000n });
    } catch { /* already closed/liquidated */ }
  }

  const runners = [];
  if (strategies.includes("hedged-pairs")) {
    runners.push(async () => {
      while (Date.now() < deadline) {
        const a = wallet(idx++), b = wallet(idx++);
        if (!(await fund(a)) || !(await fund(b))) { await sleep(2000); continue; }
        await openOrder(a, true, 1000, 2000);
        await openOrder(b, false, 1000, 2000);
        await sleep(15_000); // let the keeper fill, the loser liquidate, the hold pass
        await closeAll(a);
        await closeAll(b);
        await sleep(5_000);
      }
    });
  }
  if (strategies.includes("momentum")) {
    runners.push(async () => {
      while (Date.now() < deadline) {
        const w = wallet(idx++);
        if (!(await fund(w))) { await sleep(2000); continue; }
        const p0 = (await price()).mid;
        await sleep(10_000);
        const p1 = (await price()).mid;
        await openOrder(w, p1 >= p0, 1000, 2000);
        await sleep(20_000);
        await closeAll(w);
        await sleep(5_000);
      }
    });
  }
  if (strategies.includes("referral-sybil")) {
    runners.push(async () => {
      while (Date.now() < deadline) {
        const w = wallet(idx++);
        if (!(await fund(w))) { await sleep(2000); continue; }
        await openOrder(w, Math.random() < 0.5, 1000, 1000);
        await sleep(12_000);
        await closeAll(w);
        await sleep(4_000);
      }
    });
  }

  // Count liquidations over the window from the engine's events.
  const fromBlock = await pub.getBlockNumber();
  await Promise.all(runners.map((r) => r().catch((e) => console.error("[validate] runner error:", String(e).slice(0, 120)))));
  try {
    const logs = await pub.getContractEvents({ address: addresses.engine, abi: engineAbi, eventName: "PositionLiquidated", fromBlock });
    stats.liquidations = logs.length;
  } catch { /* ignore */ }

  return stats;
}
