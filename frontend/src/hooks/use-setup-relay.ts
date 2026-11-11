"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useApp } from "@/components/providers";
import { useKeeperStatus } from "@/hooks/use-keeper-status";
import { checkRelay, relayCandidate, type Relay } from "@/lib/setup-relay";

/** How long screens wait for the relay's answer before they show the one-transaction set-up instead. */
const PATIENCE_MS = 4_000;

/**
 * The one-signature set-up relay for this deployment, if one is healthy (docs/sign-to-trade.md): the deployment's
 * `setupRelayUrl`, else on Arc Testnet the hosted keeper's tunnel from status/keeper.json, checked with a 3 s timeout.
 * `relay` is null when there is none (the app keeps the one-transaction set-up); `checking` while it is not known yet
 * (bounded); `resolve()` waits for the answer, for a click that must decide.
 */
export function useSetupRelay(enabled = true) {
  const { config: cfg } = useApp();
  const queryClient = useQueryClient();
  const active = enabled && cfg.agentFactory !== null;
  const fromKeeper = active && !cfg.setupRelayUrl && cfg.chainId === 5_042_002;
  const keeper = useKeeperStatus(fromKeeper);
  const base = relayCandidate(cfg.setupRelayUrl, keeper.data?.relayUrl, cfg.chainId);
  const options = useMemo(
    () => ({
      queryKey: ["setup-relay", base, cfg.chainId, cfg.agentFactory] as const,
      queryFn: () => (base ? checkRelay(base, { chainId: cfg.chainId, factory: cfg.agentFactory }) : Promise.resolve(null)),
      staleTime: 30_000,
      retry: false,
    }),
    [base, cfg.chainId, cfg.agentFactory],
  );
  const health = useQuery({ ...options, enabled: active && base !== null, refetchInterval: 60_000 });

  const [patient, setPatient] = useState(true);
  useEffect(() => {
    const timer = setTimeout(() => setPatient(false), PATIENCE_MS);
    return () => clearTimeout(timer);
  }, []);
  const keeperPending = fromKeeper && keeper.data === undefined && !keeper.isError;
  const checking = active && patient && (keeperPending || (base !== null && health.data === undefined && !health.isError));

  const resolve = useCallback(async (): Promise<Relay | null> => {
    if (!active || !base) return null;
    try {
      return await queryClient.fetchQuery(options);
    } catch {
      return null;
    }
  }, [active, base, queryClient, options]);

  return { relay: active ? (health.data ?? null) : null, checking, resolve };
}
