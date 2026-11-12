"use client";

import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { QueryClient, QueryClientProvider, type Query } from "@tanstack/react-query";
import { WagmiProvider, createConfig, fallback, http, injected } from "wagmi";
import type { Chain } from "viem";
import type { RuntimeConfig } from "@/lib/config";
import { buildChain } from "@/lib/chain";
import { KrakenStore } from "@/lib/kraken";
import { passkeyDescriber } from "@/lib/passkey-describe";
import { passkeyConnector } from "@/lib/passkey-wallet";
import { HermesStore } from "@/lib/pyth";
import { PasskeyApprovals } from "@/components/onboarding/passkey-approvals";
import { MarketDataProvider } from "@/hooks/use-market-data";

type AppContextValue = {
  config: RuntimeConfig;
  chain: Chain;
  /** Tape prices (publisher mode). */
  kraken: KrakenStore | null;
  /** Pyth prices and signed updates (pyth mode). */
  hermes: HermesStore | null;
  /** RPCs in failover order: the configured one first, then Arc's public ones. Used by non-wallet signers. */
  rpcUrls: readonly string[];
};

/** Public Arc RPCs (docs.arc.io) used when the configured one fails, by chain: Arc Testnet, then Arc mainnet. */
const ARC_FALLBACK_RPCS: Record<number, readonly string[]> = {
  5042002: ["https://rpc.testnet.arc.io", "https://rpc.quicknode.testnet.arc.io", "https://rpc.drpc.testnet.arc.io", "https://rpc.blockdaemon.testnet.arc.io"],
  5042: ["https://rpc.mainnet.arc.io"],
};

const AppContext = createContext<AppContextValue | null>(null);

export function useApp(): AppContextValue {
  const value = useContext(AppContext);
  if (!value) throw new Error("useApp must be used inside <Providers>");
  return value;
}

export function useAppConfig(): RuntimeConfig {
  return useApp().config;
}

/** Query keys wagmi uses for on-chain reads. */
const CHAIN_READ_KEYS = new Set(["readContract", "readContracts", "balance"]);

export function isChainRead(query: Query): boolean {
  const head = query.queryKey[0];
  return typeof head === "string" && CHAIN_READ_KEYS.has(head);
}

/**
 * The chain, wallets, reads and prices for one deployment. Created once per mount: the config gate keys it by
 * Practice or Live, so switching builds a fresh set on the other chain.
 */
export function Providers({ config, children }: { config: RuntimeConfig; children: ReactNode }) {
  const chain = useMemo(() => buildChain(config), [config]);
  const rpcUrls = useMemo(() => [config.rpcUrl, ...(ARC_FALLBACK_RPCS[chain.id] ?? [])].filter((u, i, all) => all.indexOf(u) === i), [config.rpcUrl, chain.id]);

  const [wagmiConfig] = useState(() =>
    createConfig({
      chains: [chain],
      // Screens sign in through useSignIn(): the browser wallet directly when it is the trader's way in, otherwise
      // the sign-in sheet (passkey, browser wallet, practice on this device).
      connectors: [injected({ shimDisconnect: true }), passkeyConnector({ describe: passkeyDescriber(config) })],
      // Reads issued in the same tick travel in one JSON-RPC batch; no Multicall deployment is assumed.
      // The configured RPC first; on Arc the other public providers take over if it fails.
      transports: {
        [chain.id]: fallback(
          rpcUrls.map((u) => http(u, { batch: { wait: 12 }, retryCount: 1 })),
          { rank: false },
        ),
      },
      batch: { multicall: false },
      pollingInterval: 1_000,
      ssr: true,
    }),
  );

  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: { staleTime: 800, refetchOnWindowFocus: false, retry: 1 },
        },
      }),
  );

  const [kraken] = useState(() => (config.oracleMode === "publisher" ? new KrakenStore(config.krakenUrl) : null));
  const [hermes] = useState(() => (config.oracleMode === "pyth" ? new HermesStore(config.hermesUrl, config.pythApiKey) : null));
  useEffect(() => {
    kraken?.start();
    hermes?.start();
    return () => {
      kraken?.stop();
      hermes?.stop();
    };
  }, [kraken, hermes]);

  const value = useMemo<AppContextValue>(() => ({ config, chain, kraken, hermes, rpcUrls }), [config, chain, kraken, hermes, rpcUrls]);

  return (
    <WagmiProvider config={wagmiConfig}>
      <QueryClientProvider client={queryClient}>
        <AppContext.Provider value={value}>
          <MarketDataProvider>{children}</MarketDataProvider>
          <PasskeyApprovals />
        </AppContext.Provider>
      </QueryClientProvider>
    </WagmiProvider>
  );
}
