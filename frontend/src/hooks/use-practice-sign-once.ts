"use client";

import { useConfig } from "wagmi";
import { signMessage } from "wagmi/actions";
import { useApp } from "@/components/providers";
import { useSetupRelay } from "@/hooks/use-setup-relay";
import { useTradingAccount } from "@/hooks/use-trading-account";
import type { TxApi } from "@/hooks/use-tx";
import { useWallet } from "@/hooks/use-wallet";
import { fmtUsdc } from "@/lib/format";
import { TEST_MINT_AMOUNT } from "@/lib/actions";
import { enableBySignature, SIGN_TO_TRADE_POLICY } from "@/lib/sign-to-trade";

export type PracticeSignOnce = {
  /** "10,000": what lands in the new trading account. */
  dollars: string;
  /** One signature: the trading account and its key, and the practice dollars in it. No gas, no transaction. */
  run: (api: TxApi) => Promise<void>;
};

/**
 * Practice money without a wallet transaction. A signed-in wallet with no trading account, on a practice deployment
 * whose set-up relay is healthy, signs once: the relay opens the trading account and puts the practice dollars in it,
 * and every trade after that goes out without a pop-up (docs/sign-to-trade.md). No gas, no faucet, and no network
 * switch, so neither an empty wallet nor a rate-limited wallet RPC stands in the way. Null otherwise: with a trading
 * account its key mints, and without a relay the wallet mints, as before.
 */
export function usePracticeSignOnce(): PracticeSignOnce | null {
  const { config: cfg, chain, rpcUrls } = useApp();
  const wagmi = useConfig();
  const wallet = useWallet();
  const trading = useTradingAccount();
  const practice = cfg.collateralIsTest && cfg.agentFactory !== null && !trading.active;
  // Checked before the wallet connects (the same cached answer Start practicing uses), so the button is right at once.
  const { relay } = useSetupRelay(practice);
  const owner = wallet.address;
  if (!practice || !wallet.connected || !relay || !owner) return null;
  const fromRelay = Number(relay.health.practiceDollars ?? 0);
  const dollars = fromRelay > 0 ? fromRelay.toLocaleString("en-US") : fmtUsdc(TEST_MINT_AMOUNT, 0);
  return {
    dollars,
    run: async (api) => {
      await enableBySignature(
        { cfg, chain, rpcUrls, api, owner, relay, sign: (message) => signMessage(wagmi, { account: owner, message }) },
        SIGN_TO_TRADE_POLICY,
        trading.session,
      );
    },
  };
}
