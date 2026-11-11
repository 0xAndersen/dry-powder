"use client";

import { useEffect, useMemo, useState, type ReactNode } from "react";
import { IS_STATIC_BUILD, rawFromQuery, rawNetworksFromJson, readNetworks, type NetworkMode, type NetworkSetResult } from "@/lib/config";
import { useLocalStore } from "@/hooks/use-local-store";
import { networkMode } from "@/lib/network";
import { staticBaseUrl } from "@/lib/nav";
import { NetworkContext, type NetworkState } from "@/components/network/network-context";
import { NotConfigured } from "@/components/not-configured";
import { Providers } from "@/components/providers";

/** Static bundle: `config.json` next to the app (one deployment, or `networks.practice` and `networks.live`), then URL
 *  query overrides on top of Practice. */
async function loadStaticConfig(): Promise<NetworkSetResult> {
  const query = rawFromQuery(new URLSearchParams(window.location.search));
  let json: unknown = {};
  let fileProblem: string | null = null;
  try {
    const res = await fetch(new URL("config.json", staticBaseUrl(window.location)), { cache: "no-store" });
    if (res.ok) json = await res.json();
    else if (res.status !== 404) fileProblem = `config.json could not be loaded (HTTP ${res.status})`;
  } catch {
    fileProblem = "config.json is missing or is not valid JSON";
  }
  const result = readNetworks(rawNetworksFromJson(json), query);
  if (!result.ok && fileProblem) return { ok: false, problems: [fileProblem, ...result.problems] };
  return result;
}

/**
 * Resolves the deployment configuration before anything else renders. The server build receives it from the
 * layout; the static build fetches it in the browser. Practice is the default; Live, when the configuration has one
 * and the trader picked it, swaps every chain provider: they are keyed by the mode, so switching remounts them on
 * the other chain with nothing (wallet state, cached reads, price stores) carried across.
 */
export function ConfigGate({ server, children }: { server: NetworkSetResult | null; children: ReactNode }) {
  const [result, setResult] = useState<NetworkSetResult | null>(server);
  const [stored, setStored] = useLocalStore(networkMode);

  useEffect(() => {
    if (server || !IS_STATIC_BUILD) return;
    let cancelled = false;
    void loadStaticConfig().then((loaded) => {
      if (!cancelled) setResult(loaded);
    });
    return () => {
      cancelled = true;
    };
  }, [server]);

  const networks = result?.ok ? result.networks : null;
  // A stored Live with no live deployment (removed, or refused) falls back to Practice.
  const mode: NetworkMode = stored === "live" && networks?.live ? "live" : "practice";
  const value = useMemo<NetworkState | null>(
    () => (networks ? { ...networks, mode, setMode: (next: NetworkMode) => setStored(next === "live" && !networks.live ? "practice" : next) } : null),
    [networks, mode, setStored],
  );

  if (!result) {
    return (
      <main className="flex min-h-dvh items-center justify-center gap-2 text-muted" role="status">
        <span className="spinner" aria-hidden="true" /> Loading deployment configuration
      </main>
    );
  }
  if (!result.ok || !value) return <NotConfigured problems={result.ok ? [] : result.problems} />;
  const config = mode === "live" && value.live ? value.live : value.practice;
  return (
    <NetworkContext.Provider value={value}>
      <Providers key={mode} config={config}>
        {children}
      </Providers>
    </NetworkContext.Provider>
  );
}
