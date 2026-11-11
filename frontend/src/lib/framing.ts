/**
 * Framing and clickjacking. GitHub Pages cannot send `frame-ancestors`, so any site can put the app in a frame and
 * lay its own page over it. With instant trading on, one click places a trade with no wallet window, which makes a
 * framed app a clickjacking target. Two defences:
 *   - every route except the trade widget (`/embed`) refuses to run in a frame from another site (components/shell);
 *   - the widget asks for a second, deliberate click before an instant trade (SimpleTradeAction `guarded`): the
 *     confirm button arms only after CONFIRM_DELAY_MS, after the pointer moves on it (or a key is pressed on it), and
 *     only while IntersectionObserver v2 says nothing covers or disguises it. A browser without IOv2 (Safari,
 *     Firefox) gets a link that places the trade in Dry Powder's own tab instead.
 * A trade that goes through a browser wallet needs none of this: the wallet's own window is outside the page's
 * reach. The passkey wallet's approval is in the page, so it counts as instant here.
 *
 * Pure: no app modules, so `node --test` can import it directly.
 */

/** "top": not framed; "same-origin": framed by a page of this site; "cross-origin": framed by another site. */
export type Framing = "top" | "same-origin" | "cross-origin";

/** How the current page is framed. Reading another origin's location throws, which is the answer. */
export function framing(win: { top: unknown; self: unknown; location: { origin: string } } | undefined = typeof window === "undefined" ? undefined : window): Framing {
  if (!win) return "top";
  try {
    if (win.top === win.self) return "top";
    const top = win.top as { location: { origin: string } } | null;
    return top && top.location.origin === win.location.origin ? "same-origin" : "cross-origin";
  } catch {
    return "cross-origin";
  }
}

/**
 * Whether this browser's IntersectionObserver can tell that an element is covered, faded or transformed (v2,
 * `trackVisibility`; Chromium only today). Without it a framed widget cannot tell a disguise from the real thing.
 */
export function tracksVisibility(g: { IntersectionObserverEntry?: unknown } = globalThis as { IntersectionObserverEntry?: unknown }): boolean {
  const entry = g.IntersectionObserverEntry;
  if (typeof entry !== "function") return false;
  const proto: unknown = (entry as { prototype?: unknown }).prototype;
  return typeof proto === "object" && proto !== null && "isVisible" in proto;
}

/** The pause before a framed confirm button arms: longer than a double click, short enough not to annoy. */
export const CONFIRM_DELAY_MS = 800;

export type ConfirmGate = {
  /** When the confirm button appeared (ms). */
  shownAt: number;
  /** Now (ms). */
  now: number;
  /** The pointer moved on the button, or a key was pressed on it, after it appeared. */
  moved: boolean;
  /** IntersectionObserver v2's verdict on the button: true, false (covered, faded or transformed) or null (unknown). */
  visible: boolean | null;
};

export type ConfirmVerdict = { ready: true } | { ready: false; reason: "wait" | "move" | "covered" };

/** Whether a framed confirm click may place the trade. A browser that cannot judge visibility gets the timing and
 *  movement checks alone; one that says the button is covered never arms it. */
export function confirmVerdict({ shownAt, now, moved, visible }: ConfirmGate): ConfirmVerdict {
  if (visible === false) return { ready: false, reason: "covered" };
  if (now - shownAt < CONFIRM_DELAY_MS) return { ready: false, reason: "wait" };
  if (!moved) return { ready: false, reason: "move" };
  return { ready: true };
}
