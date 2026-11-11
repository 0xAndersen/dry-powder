"use client";

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { usePublicClient } from "wagmi";
import type { Address, Hex, PublicClient } from "viem";
import { useAppConfig } from "@/components/providers";
import type { KeeperHealth } from "@/hooks/use-keeper-status";
import { engineLensAbi, houseVaultAbi, perpEngineAbi } from "@/lib/abi";
import { erc20Abi, pythAbi } from "@/lib/abis-extra";
import type { RuntimeConfig } from "@/lib/config";
import {
  ORDER_PAGE,
  computeSolvency,
  parseSnapshot,
  type PositionInput,
  type SnapshotResult,
  type SolvencyInput,
  type SolvencyMarketInput,
  type SolvencyOrderInput,
  type SolvencyReport,
} from "@/lib/solvency";
import { statsUrlFor } from "@/lib/stats-file";

/** The page reads the chain again this often. */
export const SOLVENCY_REFRESH_MS = 10_000;
const ZERO32 = `0x${"0".repeat(64)}`;

export type SolvencyRead = {
  report: SolvencyReport;
  input: SolvencyInput;
  /** The positions of the account on view (wallet or ?account=), read at the same block; null without one. */
  positions: (PositionInput & { key: Hex })[] | null;
};

/**
 * Every read the solvency figures need, pinned to one block: the latest when the read starts. Pinning makes the
 * figures consistent with one another, and lets anyone repeat each call at that block and get the same answer.
 * Behind a load balancer the node that answers may not have the newest block yet, so a failed read is tried once
 * more a few blocks back.
 */
async function readSolvencyInput(client: PublicClient, cfg: RuntimeConfig, account: Address | null): Promise<Omit<SolvencyRead, "report">> {
  const head = await client.getBlock({ blockTag: "latest" });
  try {
    return await readAt(client, cfg, account, head);
  } catch (error) {
    if (head.number < 4n) throw error;
    return readAt(client, cfg, account, await client.getBlock({ blockNumber: head.number - 3n }));
  }
}

/** The reads at one block. Reads issued together travel in one JSON-RPC batch (the app's transport batches them). */
async function readAt(client: PublicClient, cfg: RuntimeConfig, account: Address | null, head: { number: bigint; timestamp: bigint }): Promise<Omit<SolvencyRead, "report">> {
  const blockNumber = head.number;
  const vault = { address: cfg.houseVault, abi: houseVaultAbi, blockNumber } as const;
  const engine = { address: cfg.perpEngine, abi: perpEngineAbi, blockNumber } as const;
  const lens = { address: cfg.engineLens, abi: engineLensAbi, blockNumber } as const;

  const [
    totalHouseBalance,
    totalAssets,
    markedValue,
    entryValue,
    pendingStakerYield,
    freeLiquidity,
    totalShortfall,
    totalOpenInterest,
    totalExposure,
    maxOiToNavBps,
    maxProfitMultiple,
    reservedLiquidity,
    unrealizedTraderPnl,
    totalClaimable,
    orderCount,
    positionCount,
    paused,
    maxPriceAge,
    usdc,
    oracle,
    views,
    traderPositions,
  ] = await Promise.all([
    client.readContract({ ...vault, functionName: "totalHouseBalance" }),
    client.readContract({ ...vault, functionName: "totalAssets" }),
    client.readContract({ ...vault, functionName: "markedValue" }),
    client.readContract({ ...vault, functionName: "entryValue" }),
    client.readContract({ ...vault, functionName: "pendingStakerYield" }),
    client.readContract({ ...vault, functionName: "freeLiquidity" }),
    client.readContract({ ...vault, functionName: "totalShortfall" }),
    client.readContract({ ...engine, functionName: "totalOpenInterest" }),
    client.readContract({ ...engine, functionName: "totalExposure" }),
    client.readContract({ ...engine, functionName: "maxOiToNavBps" }),
    client.readContract({ ...engine, functionName: "maxProfitMultiple" }),
    client.readContract({ ...engine, functionName: "reservedLiquidity" }),
    client.readContract({ ...engine, functionName: "unrealizedTraderPnl" }),
    client.readContract({ ...engine, functionName: "totalClaimable" }),
    client.readContract({ ...engine, functionName: "orderCount" }),
    client.readContract({ ...engine, functionName: "positionCount" }),
    client.readContract({ ...engine, functionName: "paused" }),
    client.readContract({ ...engine, functionName: "maxPriceAge" }),
    client.readContract({ ...engine, functionName: "usdc" }),
    client.readContract({ ...engine, functionName: "pyth" }),
    client.readContract({ ...lens, functionName: "getMarkets" }),
    account ? client.readContract({ ...lens, functionName: "getTraderPositions", args: [account] }) : Promise.resolve(null),
  ]);

  const markets: SolvencyMarketInput[] = views.map((x) => ({
    id: x.id.toLowerCase() as Hex,
    symbol: x.market.symbol,
    feedId: x.market.feedId.toLowerCase() as Hex,
    quoteFeedId: x.market.quoteFeedId.toLowerCase() === ZERO32 ? null : (x.market.quoteFeedId.toLowerCase() as Hex),
    enabled: x.market.enabled,
    expiry: Number(x.market.expiry),
    feeMode: Number(x.market.feeMode ?? 0),
    maxOiPerSide: x.market.maxOiPerSide,
    longOi: x.market.longOi,
    shortOi: x.market.shortOi,
    longUnits: x.market.longUnits,
    shortUnits: x.market.shortUnits,
    longMargin: x.market.longMargin ?? 0n,
    shortMargin: x.market.shortMargin ?? 0n,
    settlementPrice: x.market.settlementPrice,
    hasPrice: x.hasPrice,
    mid: x.price.mid,
    publishTime: Number(x.price.publishTime),
  }));

  // Every open order, a page at a time (the order of ids is stable within one block).
  const pages: Promise<readonly [readonly bigint[], readonly { orderType: number; margin: bigint; feeBudget: bigint; executionFee: bigint; takeProfit: bigint; stopLoss: bigint }[]]>[] = [];
  for (let offset = 0n; offset < orderCount; offset += BigInt(ORDER_PAGE)) {
    pages.push(client.readContract({ ...lens, functionName: "getOrders", args: [offset, BigInt(ORDER_PAGE)] }));
  }
  // Each feed once, in the order the markets list them. A feed the oracle has never received reverts.
  const feedIds = [...new Set(markets.flatMap((m) => (m.quoteFeedId ? [m.feedId, m.quoteFeedId] : [m.feedId])))];
  const [engineBalance, vaultBalance, orderPages, stored] = await Promise.all([
    client.readContract({ address: usdc, abi: erc20Abi, functionName: "balanceOf", args: [cfg.perpEngine], blockNumber }),
    client.readContract({ address: usdc, abi: erc20Abi, functionName: "balanceOf", args: [cfg.houseVault], blockNumber }),
    Promise.all(pages),
    Promise.all(feedIds.map((id) => client.readContract({ address: oracle, abi: pythAbi, functionName: "getPriceUnsafe", args: [id], blockNumber }).catch(() => null))),
  ]);
  const orders: SolvencyOrderInput[] = orderPages.flatMap(([, page]) =>
    page.map((o) => ({ orderType: Number(o.orderType), margin: o.margin, feeBudget: o.feeBudget, executionFee: o.executionFee, takeProfit: o.takeProfit, stopLoss: o.stopLoss })),
  );

  return {
    input: {
      block: Number(blockNumber),
      blockTime: Number(head.timestamp),
      addresses: { engine: cfg.perpEngine, lens: cfg.engineLens, vault: cfg.houseVault, usdc, oracle },
      vault: { totalHouseBalance, totalAssets, markedValue, entryValue, pendingStakerYield, freeLiquidity, totalShortfall, balance: vaultBalance },
      engine: {
        totalOpenInterest,
        totalExposure,
        maxOiToNavBps,
        maxProfitMultiple,
        reservedLiquidity,
        unrealizedTraderPnl,
        totalClaimable,
        orderCount,
        positionCount,
        paused,
        maxPriceAge,
        balance: engineBalance,
      },
      markets,
      orders,
      feeds: feedIds.map((id, i) => ({ id, publishTime: stored[i] ? Number(stored[i]!.publishTime) : null })),
    },
    positions: traderPositions
      ? traderPositions.map((v) => ({
          key: v.key,
          priceId: v.position.priceId.toLowerCase() as Hex,
          isLong: v.position.isLong,
          margin: v.position.margin,
          size: v.position.size,
          entryPrice: v.position.entryPrice,
        }))
      : null,
  };
}

/** The solvency report, read from the chain every 10 seconds. Keeps the last report while a read is in flight. */
export function useSolvency(account: Address | null) {
  const cfg = useAppConfig();
  const client = usePublicClient({ chainId: cfg.chainId });
  return useQuery({
    queryKey: ["solvency", cfg.chainId, cfg.perpEngine, cfg.engineLens, cfg.houseVault, account?.toLowerCase() ?? null],
    enabled: client !== undefined,
    refetchInterval: SOLVENCY_REFRESH_MS,
    placeholderData: keepPreviousData,
    queryFn: async (): Promise<SolvencyRead> => {
      const read = await readSolvencyInput(client!, cfg, account);
      return { ...read, report: computeSolvency(read.input) };
    },
  });
}

/**
 * Where the keeper publishes its files for this deployment: next to the indexer's stats.json (the repository's
 * `status` branch for Arc Testnet, or the deployment's `statsUrl`). Null when it publishes none.
 */
export function statusFileUrl(cfg: RuntimeConfig, name: "keeper.json" | "solvency.json"): string | null {
  const stats = statsUrlFor(cfg);
  if (!stats) return null;
  try {
    return new URL(name, stats).toString();
  } catch {
    return null;
  }
}

async function fetchJson(url: string): Promise<unknown | null> {
  // The raw file host caches for minutes; a per-minute query string keeps reads at most a minute behind it.
  const res = await fetch(`${url}${url.includes("?") ? "&" : "?"}t=${Math.floor(Date.now() / 60_000)}`, { cache: "no-store" });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/** The keeper's heartbeat (keeper.json) and its solvency snapshot (solvency.json), when it publishes them. */
export function useKeeperFiles() {
  const cfg = useAppConfig();
  const keeperUrl = statusFileUrl(cfg, "keeper.json");
  const snapshotUrl = statusFileUrl(cfg, "solvency.json");
  const keeper = useQuery({
    queryKey: ["status-file", keeperUrl],
    enabled: keeperUrl !== null,
    refetchInterval: 60_000,
    retry: 1,
    queryFn: async () => (await fetchJson(keeperUrl!)) as KeeperHealth | null,
  });
  const snapshot = useQuery({
    queryKey: ["status-file", snapshotUrl],
    enabled: snapshotUrl !== null,
    refetchInterval: 60_000,
    retry: 1,
    queryFn: async (): Promise<SnapshotResult | null> => {
      const json = await fetchJson(snapshotUrl!);
      return json === null ? null : parseSnapshot(json, { chainId: cfg.chainId, engine: cfg.perpEngine });
    },
  });
  return { keeperUrl, snapshotUrl, keeper, snapshot };
}
