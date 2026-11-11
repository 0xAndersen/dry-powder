import { createLocalStore } from "./storage";

/** How the trader last signed in here: a browser wallet, a passkey, or practice on this device with no wallet. */
export type SignInChoice = "browser" | "passkey" | "device";

export const signInChoice = createLocalStore<SignInChoice | null>("dp:sign-in:v1", null, (stored) =>
  stored === "browser" || stored === "passkey" || stored === "device" ? stored : null,
);

/** A wallet extension (MetaMask, Rabby, …) injected `window.ethereum` into the page. */
export const hasBrowserWallet = (): boolean => typeof window !== "undefined" && !!(window as { ethereum?: unknown }).ethereum;

/**
 * Whether a "Sign in" button may connect the browser wallet straight away instead of opening the sign-in sheet: the
 * wallet is there and it is the trader's way in, because they used it last time, or because nothing else (a passkey,
 * practice on this device) was ever used here. Everyone else gets the sheet, which works with no extension at all.
 */
export function browserWalletChosen(present: boolean, choice: SignInChoice | null, passkeysHere: number): boolean {
  if (!present) return false;
  if (choice !== null) return choice === "browser";
  return passkeysHere === 0;
}
