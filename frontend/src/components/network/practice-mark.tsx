"use client";

import { useApp } from "@/components/providers";

/**
 * "Practice": the calm mark next to money in Practice (test tUSDC on Arc Testnet). Renders nothing in
 * Live. `compact` is the coin alone, for tight spots such as the header's balance.
 */
export function PracticeMark({ className = "", compact = false }: { className?: string; compact?: boolean }) {
  const { config } = useApp();
  if (config.network !== "practice") return null;
  const title = "Practice: test tUSDC on Arc Testnet, not real USDC";
  if (compact) {
    return (
      <span className={`practice-mark ${className}`} data-compact="" title={title} data-testid="practice-mark">
        <span className="sr-only">Practice money</span>
      </span>
    );
  }
  return (
    <span className={`practice-mark ${className}`} title={title} data-testid="practice-mark">
      Practice
    </span>
  );
}
