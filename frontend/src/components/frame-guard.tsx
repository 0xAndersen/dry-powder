"use client";

import { useEffect, useRef, useState, type RefObject } from "react";
import { CONFIRM_DELAY_MS, confirmVerdict, tracksVisibility } from "@/lib/framing";

/**
 * The trade button of the widget in another site's frame when no wallet window would follow the click (instant
 * trading, or the passkey wallet, whose approval step is in the page too). The first click only asks; the trade goes
 * on a second click on a confirm button that arms after CONFIRM_DELAY_MS and a pointer movement or key press on it,
 * and never while the browser says it is covered. A browser that cannot tell whether it is covered (no
 * IntersectionObserver v2: Safari, Firefox) gets a link to place the trade in Dry Powder's own tab instead, because a
 * pause and a movement alone can be lured out of a visitor.
 */
export function GuardedPlace({
  label,
  confirmLabel,
  dir,
  disabled,
  busy,
  onPlace,
  openHref,
}: {
  /** The button's words before the first click (the order, or why it cannot be placed). */
  label: string;
  /** The order in words, for the confirm button. */
  confirmLabel: string;
  dir: string | undefined;
  disabled: boolean;
  busy: boolean;
  onPlace: () => void;
  /** The trade in the full app, for browsers that cannot judge visibility. */
  openHref: string;
}) {
  const [tracking] = useState(tracksVisibility);
  const [shownAt, setShownAt] = useState<number | null>(null);
  const [moved, setMovedState] = useState(false);
  // Read by the click handler, which runs before a re-render could show it a state update from the same gesture.
  const movedRef = useRef(false);
  const setMoved = (value: boolean) => {
    movedRef.current = value;
    setMovedState(value);
  };
  const [now, setNow] = useState(0);
  const confirm = useRef<HTMLButtonElement>(null);
  const visible = useTrackedVisibility(confirm, shownAt !== null);

  useEffect(() => {
    if (shownAt === null) return;
    const timer = setTimeout(() => setNow(Date.now()), CONFIRM_DELAY_MS + 20);
    return () => clearTimeout(timer);
  }, [shownAt]);
  // A confirm left open goes back to the first step after a while, so a stale one cannot be clicked later.
  useEffect(() => {
    if (shownAt === null) return;
    const timer = setTimeout(() => setShownAt(null), 20_000);
    return () => clearTimeout(timer);
  }, [shownAt]);

  if (!tracking) {
    return (
      <div className="flex flex-col gap-2">
        <a className="s-go grid place-items-center" data-dir={disabled ? undefined : dir} href={openHref} target="_blank" rel="noopener noreferrer" data-testid="simple-open-app">
          {disabled ? label : "Place this trade in Dry Powder"}
        </a>
        <p className="text-center text-xs text-muted">This browser can&apos;t tell whether the page around this card hides it, so trades open in Dry Powder&apos;s own tab.</p>
      </div>
    );
  }

  if (shownAt === null || busy) {
    return (
      <button
        type="button"
        className="s-go"
        data-dir={disabled ? undefined : dir}
        disabled={disabled || busy}
        onClick={() => {
          setMoved(false);
          setNow(Date.now());
          setShownAt(Date.now());
        }}
        data-testid="simple-place"
      >
        {busy ? "Placing…" : label}
      </button>
    );
  }

  const verdict = confirmVerdict({ shownAt, now: Math.max(now, Date.now()), moved, visible });
  const covered = !verdict.ready && verdict.reason === "covered";
  return (
    <div className="flex flex-col gap-2" data-testid="guarded-confirm">
      <button
        ref={confirm}
        type="button"
        className="s-go"
        // Neutral until armed, then the trade's colour. Not faded: IntersectionObserver v2 counts any opacity under 1
        // as not visible, so a faded button would never arm.
        data-dir={verdict.ready ? dir : undefined}
        aria-disabled={!verdict.ready}
        data-armed={verdict.ready ? "true" : "false"}
        // A mouse has to move on the button; a touch or a pen counts at the touch itself (they move no pointer
        // first), so on phones the pause and the visibility check do the work.
        onPointerMove={(e) => {
          if (e.pointerType === "mouse") setMoved(true);
        }}
        onPointerDown={(e) => {
          if (e.pointerType !== "mouse") setMoved(true);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") setMoved(true);
        }}
        onClick={() => {
          const v = confirmVerdict({ shownAt, now: Date.now(), moved: movedRef.current, visible });
          if (!v.ready) return;
          setShownAt(null);
          onPlace();
        }}
        data-testid="simple-confirm"
      >
        {covered ? "Paused: this card is covered" : `Confirm: ${confirmLabel}`}
      </button>
      <p className="text-center text-xs text-muted" role="status">
        {covered
          ? "Something on this page covers the card, so trading is paused here. Open the trade in Dry Powder instead."
          : "This card is on another site. Check the order, then confirm it."}{" "}
        <button type="button" className="underline underline-offset-2" onClick={() => setShownAt(null)} data-testid="simple-confirm-cancel">
          Cancel
        </button>
      </p>
    </div>
  );
}

/**
 * What the app shows instead of itself when another site frames any route but the trade widget (lib/framing.ts).
 * Nothing that trades is rendered, so there is nothing to click through a disguise.
 */
export function FramedNotice() {
  const href = typeof window === "undefined" ? "" : window.location.href;
  return (
    <main id="main" className="mx-auto max-w-md px-4 py-24 text-center" role="alert" data-testid="framed-notice">
      <h1 className="wide text-2xl font-semibold">Open Dry Powder in its own tab</h1>
      <p className="mt-3 text-muted">
        Another site has put this page inside its own. To keep your account safe, Dry Powder runs only in a tab of its
        own, where you can see everything you click.
      </p>
      <a href={href} target="_blank" rel="noopener noreferrer" className="btn btn-primary mt-6">
        Open Dry Powder
      </a>
    </main>
  );
}

/**
 * IntersectionObserver v2's view of `ref`: false while the element is covered, faded, filtered or transformed by the
 * page around it, true while it is plainly visible, null where the browser cannot tell (it lacks `trackVisibility`).
 */
export function useTrackedVisibility(ref: RefObject<HTMLElement | null>, active: boolean): boolean | null {
  const [visible, setVisible] = useState<boolean | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (!active || !el || typeof IntersectionObserver === "undefined") {
      setVisible(null);
      return;
    }
    let observer: IntersectionObserver;
    try {
      // `trackVisibility` needs `delay` of at least 100 ms; browsers without it ignore both and never set isVisible.
      const options = { threshold: [1], trackVisibility: true, delay: 100 } as IntersectionObserverInit;
      observer = new IntersectionObserver((entries) => {
        const last = entries[entries.length - 1] as IntersectionObserverEntry & { isVisible?: boolean };
        setVisible(typeof last.isVisible === "boolean" ? last.isVisible : null);
      }, options);
    } catch {
      setVisible(null);
      return;
    }
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref, active]);
  return visible;
}
