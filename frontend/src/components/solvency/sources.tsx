"use client";

import { createContext, useContext, type ReactNode } from "react";
import { useAppConfig } from "@/components/providers";
import type { RuntimeConfig } from "@/lib/config";
import type { SolvencyInput } from "@/lib/solvency";

type ContractKey = "vault" | "engine" | "lens" | "usdc" | "oracle";

/** Where a figure comes from: a contract, the view it calls, and the `cast` signature that decodes the answer. */
type Source = { contract: ContractKey; view: string; sig: string; arg?: ContractKey | "id" | "feed" | "account" };

const MARKET_TUPLE = "(bool,bool,uint16,uint8,uint64,uint64,bytes32,bytes32,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,int256,uint256,string)";

export const SOURCES = {
  assets: { contract: "vault", view: "totalHouseBalance()", sig: "totalHouseBalance()(uint256)" },
  nav: { contract: "vault", view: "totalAssets()", sig: "totalAssets()(uint256)" },
  marked: { contract: "vault", view: "markedValue()", sig: "markedValue()(uint256)" },
  entry: { contract: "vault", view: "entryValue()", sig: "entryValue()(uint256)" },
  stakerYield: { contract: "vault", view: "pendingStakerYield()", sig: "pendingStakerYield()(uint256)" },
  freeLiquidity: { contract: "vault", view: "freeLiquidity()", sig: "freeLiquidity()(uint256)" },
  shortfall: { contract: "vault", view: "totalShortfall()", sig: "totalShortfall()(uint256)" },
  vaultBalance: { contract: "usdc", view: "balanceOf(vault)", sig: "balanceOf(address)(uint256)", arg: "vault" },
  multiple: { contract: "engine", view: "maxProfitMultiple()", sig: "maxProfitMultiple()(uint256)" },
  totalOpenInterest: { contract: "engine", view: "totalOpenInterest()", sig: "totalOpenInterest()(uint256)" },
  totalExposure: { contract: "engine", view: "totalExposure()", sig: "totalExposure()(uint256)" },
  maxOiToNavBps: { contract: "engine", view: "maxOiToNavBps()", sig: "maxOiToNavBps()(uint256)" },
  reservedLiquidity: { contract: "engine", view: "reservedLiquidity()", sig: "reservedLiquidity()(uint256)" },
  traderPnl: { contract: "engine", view: "unrealizedTraderPnl()", sig: "unrealizedTraderPnl()(int256)" },
  claimable: { contract: "engine", view: "totalClaimable()", sig: "totalClaimable()(uint256)" },
  engineBalance: { contract: "usdc", view: "balanceOf(engine)", sig: "balanceOf(address)(uint256)", arg: "engine" },
  orderCount: { contract: "engine", view: "orderCount()", sig: "orderCount()(uint256)" },
  maxPriceAge: { contract: "engine", view: "maxPriceAge()", sig: "maxPriceAge()(uint256)" },
  paused: { contract: "engine", view: "paused()", sig: "paused()(bool)" },
  markets: { contract: "lens", view: "getMarkets()", sig: "getMarkets()" },
  market: { contract: "engine", view: "getMarket(id)", sig: `getMarket(bytes32)(${MARKET_TUPLE})`, arg: "id" },
  orders: { contract: "lens", view: "getOrders(offset, limit)", sig: "getOrders(uint256,uint256)" },
  feeds: { contract: "oracle", view: "getPriceUnsafe(feed)", sig: "getPriceUnsafe(bytes32)((int64,uint64,int32,uint256))", arg: "feed" },
  positions: { contract: "lens", view: "getTraderPositions(account)", sig: "getTraderPositions(address)", arg: "account" },
} as const satisfies Record<string, Source>;

export type SourceKey = keyof typeof SOURCES;

type Addresses = SolvencyInput["addresses"];
const AddressContext = createContext<Addresses | null>(null);

export function SourceAddresses({ addresses, children }: { addresses: Addresses | null; children: ReactNode }) {
  return <AddressContext.Provider value={addresses}>{children}</AddressContext.Provider>;
}

/** The name a reader looks for in the explorer and in contracts/src. */
export function contractName(cfg: RuntimeConfig, key: ContractKey): string {
  if (key === "vault") return "HouseVault";
  if (key === "engine") return "PerpEngine";
  if (key === "lens") return "EngineLens";
  if (key === "usdc") return cfg.collateralSymbol;
  return cfg.oracleMode === "publisher" ? "PublisherOracle" : "Pyth";
}

function contractAddress(cfg: RuntimeConfig, addresses: Addresses | null, key: ContractKey): string | null {
  if (key === "vault") return cfg.houseVault;
  if (key === "engine") return cfg.perpEngine;
  if (key === "lens") return cfg.engineLens;
  return addresses?.[key] ?? null;
}

/** The explorer's page for a contract, on its read tab where the explorer has one (Blockscout's). */
export function explorerLink(cfg: RuntimeConfig, address: string): string {
  return `${cfg.explorerUrl}/address/${address}?tab=read_contract`;
}

/** "HouseVault.totalHouseBalance()", linking to the contract in the explorer. */
export function Src({ s, prefix }: { s: SourceKey; prefix?: string }) {
  const cfg = useAppConfig();
  const addresses = useContext(AddressContext);
  const source: Source = SOURCES[s];
  const name = contractName(cfg, source.contract);
  const address = contractAddress(cfg, addresses, source.contract);
  const text = (
    <>
      {name}.{source.view}
    </>
  );
  return (
    <span className="num text-2xs text-faint [overflow-wrap:anywhere]">
      {prefix ? `${prefix} ` : null}
      {address ? (
        <a
          className="underline decoration-dotted underline-offset-2 hover:text-muted"
          href={explorerLink(cfg, address)}
          target="_blank"
          rel="noreferrer"
          title={`${name} at ${address}: open it in the explorer`}
        >
          {text}
        </a>
      ) : (
        text
      )}
    </span>
  );
}

/** Shell commands that repeat the page's reads at its block with Foundry's `cast`. */
export function castCommands(cfg: RuntimeConfig, addresses: Addresses, block: number, extra: { marketIds: string[]; feedIds: string[]; account: string | null }): string {
  const at = `--block ${block} --rpc-url ${cfg.rpcUrl}`;
  const line = (s: SourceKey, arg?: string) => {
    const source: Source = SOURCES[s];
    const address = contractAddress(cfg, addresses, source.contract) ?? "<address>";
    return `cast call ${address} "${source.sig}"${arg ? ` ${arg}` : ""} ${at}`;
  };
  const out = [
    "# The vault: what pays winners, its NAV, and what it holds",
    line("assets"),
    line("nav"),
    line("marked"),
    line("stakerYield"),
    line("shortfall"),
    line("vaultBalance", addresses.vault),
    "",
    "# The engine: the profit cap, open interest, exposure and its caps, deferred payments, what it holds",
    line("multiple"),
    line("totalOpenInterest"),
    line("totalExposure"),
    line("maxOiToNavBps"),
    line("reservedLiquidity"),
    line("traderPnl"),
    line("claimable"),
    line("engineBalance", addresses.engine),
    "",
    "# Each market with positions: fields 11 to 16 are longOi, shortOi, longUnits, shortUnits, longMargin, shortMargin",
    ...extra.marketIds.map((id) => line("market", id)),
    "",
    "# Every market and open order at once (decode with the ABIs in frontend/src/lib/abi.ts)",
    line("markets"),
    `cast call ${addresses.lens} "getOrders(uint256,uint256)" 0 500 ${at}`,
    "",
    "# Oracle publish times, one per feed (the fourth field)",
    ...extra.feedIds.map((id) => line("feeds", id)),
  ];
  if (extra.account) out.push("", "# This account's positions", line("positions", extra.account));
  return out.join("\n");
}
