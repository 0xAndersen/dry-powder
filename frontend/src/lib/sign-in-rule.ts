// Which way a "Sign in" button signs in, as a plain function (no app imports, so it is tested on its own).

/** How the trader last signed in here: a browser wallet, a passkey, or practice on this device with no wallet. */
export type SignInChoice = "browser" | "passkey" | "device";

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
