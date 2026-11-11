"use client";

import { useCallback } from "react";
import { useConnect } from "wagmi";
import { openSignIn } from "@/components/onboarding/open-sheets";
import { useApp } from "@/components/providers";
import { useLocalStore } from "@/hooks/use-local-store";
import { PASSKEY_CONNECTOR_ID, passkeys, rememberedPasskeys } from "@/lib/passkey-wallet";
import { browserWalletChosen, hasBrowserWallet, signInChoice } from "@/lib/sign-in";

export type SignIn = {
  /** Connects the browser wallet when it is the trader's way in; otherwise opens the sign-in sheet. */
  signIn: () => void;
  /** `signIn` connects the browser wallet directly (no sheet). */
  direct: boolean;
  connecting: boolean;
  /** The browser wallet refused or failed (direct sign-in only). */
  error: Error | null;
  reset: () => void;
};

/**
 * The one way every "Sign in" or "Connect" button signs in. Without a wallet extension, or once a passkey was used
 * here, a button that connected the extension directly did nothing at all; this opens the sheet instead (passkey,
 * browser wallet, practice on this device).
 */
export function useSignIn(): SignIn {
  const { chain } = useApp();
  const { connect, connectors, isPending, error, reset } = useConnect();
  const [known] = useLocalStore(passkeys);
  const [choice] = useLocalStore(signInChoice);
  const browser = connectors.find((c) => c.id !== PASSKEY_CONNECTOR_ID);
  // Everything below the shell renders in the browser only, so window.ethereum can be read while rendering.
  const direct = !!browser && browserWalletChosen(hasBrowserWallet(), choice, rememberedPasskeys(known).length);

  const signIn = useCallback(() => {
    if (!direct || !browser) {
      openSignIn();
      return;
    }
    reset();
    connect({ connector: browser, chainId: chain.id }, { onSuccess: () => signInChoice.set("browser") });
  }, [direct, browser, connect, reset, chain.id]);

  return { signIn, direct, connecting: isPending, error: direct ? error : null, reset };
}
