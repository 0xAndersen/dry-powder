import { browserWalletChosen, type SignInChoice } from "./sign-in-rule";
import { createLocalStore } from "./storage";

export { browserWalletChosen, type SignInChoice };

/** The way in used last on this device; the sheet records it, useSignIn() reads it. */
export const signInChoice = createLocalStore<SignInChoice | null>("dp:sign-in:v1", null, (stored) =>
  stored === "browser" || stored === "passkey" || stored === "device" ? stored : null,
);

/** A wallet extension (MetaMask, Rabby, …) injected `window.ethereum` into the page. */
export const hasBrowserWallet = (): boolean => typeof window !== "undefined" && !!(window as { ethereum?: unknown }).ethereum;
