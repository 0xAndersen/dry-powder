import { getAddress, isAddress, type Address } from "viem";

/**
 * The trade widget (`/embed/`, loaded by `public/widget.js`): one market's Simple-mode card inside another site's
 * page. Everything it takes comes from its own address, which the host page writes: so it reads only these five
 * parameters, never the deployment overrides the app accepts (see config-gate.tsx), and checks each one.
 */
export const EMBED_DEFAULT_MARKET = "BTC-USD-TURBO";

export type EmbedParams = {
  /** Market symbol (`BTC-USD-TURBO`, `ETH-USD`) or id. */
  market: string;
  /** The side the card starts on. */
  side: "up" | "down" | null;
  /** Collateral, in whole units, the card starts with: a preset, or any other amount. */
  amount: number | null;
  /** The builder who placed the widget: offered as the trader's referrer. */
  ref: Address | null;
  /** The host's theme; null follows the visitor's system setting. */
  theme: "dark" | "light" | null;
};

const SIDES: Readonly<Record<string, "up" | "down">> = { up: "up", long: "up", buy: "up", down: "down", short: "down", sell: "down" };

export function readEmbedParams(search: string | URLSearchParams): EmbedParams {
  const q = typeof search === "string" ? new URLSearchParams(search) : search;
  const get = (key: string) => (q.get(key) ?? "").trim();
  const market = get("market");
  const amount = get("amount");
  const ref = get("ref");
  const theme = get("theme").toLowerCase();
  return {
    market: /^[A-Za-z0-9._/-]{1,66}$/.test(market) ? market : EMBED_DEFAULT_MARKET,
    side: SIDES[get("side").toLowerCase()] ?? null,
    amount: /^\d{1,9}(\.\d{1,6})?$/.test(amount) && Number(amount) > 0 ? Number(amount) : null,
    ref: isAddress(ref, { strict: false }) && !/^0x0{40}$/i.test(ref) ? getAddress(ref) : null,
    theme: theme === "dark" || theme === "light" ? theme : null,
  };
}

/** The one message the widget sends the page around it: its height in CSS pixels, whenever that changes. */
export const HEIGHT_MESSAGE = "dry-powder:height";

export function heightMessage(height: number): { type: typeof HEIGHT_MESSAGE; height: number } {
  return { type: HEIGHT_MESSAGE, height: Math.max(0, Math.ceil(height)) };
}

/**
 * The full app on one market, from the app's base address (with a trailing slash): its home page, which opens the
 * mode the visitor chose, Simple on that market's sheet (`m`) or the terminal on it (`market`), with the builder's
 * referral carried over (`ref`).
 */
export function fullAppUrl(base: string, slug: string, ref: Address | null): string {
  const q = new URLSearchParams({ m: slug, market: slug });
  if (ref) q.set("ref", ref);
  return `${base}?${q.toString()}`;
}
