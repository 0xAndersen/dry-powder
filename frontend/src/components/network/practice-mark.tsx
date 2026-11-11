"use client";

import { useApp } from "@/components/providers";

/**
 * "Practice dollars": the calm mark next to money in Practice (test collateral on Arc Testnet). Renders nothing in
 * Live. `compact` is the coin alone, for tight spots such as the header's balance.
 */
export function PracticeMark({ className = "", compact = false }: { className?: string; compact?: boolean }) {
  const { config } = useApp();
  if (config.network !== "practice") return null;
  const title = "Practice dollars: test money on Arc Testnet, not real USDC";
  if (compact) {
    return (
      <span className={`practice-mark ${className}`} data-compact="" title={title} data-testid="practice-mark">
        <span className="sr-only">Practice dollars</span>
      </span>
    );
  }
  return (
    <span className={`practice-mark ${className}`} title={title} data-testid="practice-mark">
      Practice dollars
    </span>
  );
}
