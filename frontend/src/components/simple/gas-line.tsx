"use client";

import { useState } from "react";
import { useBalance } from "wagmi";
import type { Address } from "viem";
import { openFunds } from "@/components/onboarding/open-sheets";
import { useApp } from "@/components/providers";

/** Circle's faucet: free test USDC (Arc's gas) on Arc Testnet. It has no deep link, so the address goes on the clipboard. */
export const FAUCET_URL = "https://faucet.circle.com";

/**
 * Below this, whoever sends the next transaction cannot pay for it. A keeper-filled order with its approval is about
 * half a million gas; at Arc's 25 gwei cap that is about 0.0125 USDC, with room to spare here.
 */
export const GAS_FOR_NEXT_STEP = 20_000_000_000_000_000n;

/**
 * Native USDC (Arc's gas) of the account that sends the next step: the instant-trading key when trades go out from
 * the trading account, otherwise the wallet. Polled every 3 s, so the sheet carries on by itself when gas arrives.
 */
export function useGasForNextStep(payer: Address | undefined): { balance: bigint | undefined; short: boolean } {
  const { config: cfg } = useApp();
  const q = useBalance({ address: payer, chainId: cfg.chainId, query: { enabled: payer !== undefined, refetchInterval: 3_000 } });
  const balance = q.data?.value;
  return { balance, short: balance !== undefined && balance < GAS_FOR_NEXT_STEP };
}

/**
 * One line when the next step needs gas. Practice: "Get free test gas" copies the address and opens Circle's faucet.
 * Live: there is no faucet, so it opens the deposit sheet. The instant-trading key is topped up from its own sheet.
 */
export function GasLine({ address, payer, onTopUpKey, testId = "simple-gas" }: { address: Address; payer: "wallet" | "key"; onTopUpKey?: () => void; testId?: string }) {
  const { config: cfg } = useApp();
  const [copied, setCopied] = useState(false);
  if (payer === "key") {
    return (
      <p className="gas-line" role="status" data-testid={testId}>
        Your trading key is out of gas for orders.{" "}
        {onTopUpKey ? (
          <button type="button" className="link" onClick={onTopUpKey} data-testid="simple-gas-top-up">
            Top it up
          </button>
        ) : null}
      </p>
    );
  }
  if (cfg.network === "live") {
    return (
      <p className="gas-line" role="status" data-testid={testId}>
        Your wallet needs a little USDC on Arc to pay network fees.{" "}
        <button type="button" className="link" onClick={() => openFunds("add")} data-testid="simple-gas-deposit">
          Add USDC
        </button>
      </p>
    );
  }
  const copy = () => {
    void navigator.clipboard
      ?.writeText(address)
      .then(() => setCopied(true))
      .catch(() => setCopied(false));
  };
  return (
    <p className="gas-line" role="status" data-testid={testId}>
      Your wallet needs a little test USDC on Arc to pay network fees.{" "}
      <a className="link font-semibold" href={FAUCET_URL} target="_blank" rel="noreferrer" onClick={copy} data-testid={`${testId}-faucet`}>
        Get free test gas
      </a>
      {copied ? <span className="text-muted"> Your address is copied: paste it there. This carries on once it arrives.</span> : null}
    </p>
  );
}
