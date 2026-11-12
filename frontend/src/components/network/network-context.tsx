"use client";

import { createContext, useContext } from "react";
import type { NetworkMode, NetworkSet } from "@/lib/config";

export type NetworkState = NetworkSet & {
  /** The deployment the app runs on now. */
  mode: NetworkMode;
  /** Switches at once (the providers remount on the other chain). Live needs a live deployment; the toggle confirms it first. */
  setMode: (mode: NetworkMode) => void;
};

export const NetworkContext = createContext<NetworkState | null>(null);

/** Practice or Live, both deployments, and the switch. Lives above the chain providers, so switching remounts them. */
export function useNetwork(): NetworkState {
  const value = useContext(NetworkContext);
  if (!value) throw new Error("useNetwork must be used inside <ConfigGate>");
  return value;
}
