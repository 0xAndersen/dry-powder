"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import { AppLink } from "@/components/app-link";
import { emptyToasts, toastStore, topToast, type Toast } from "@/lib/toasts";

/**
 * Notifications, in a lane kept for them over the header bar (globals.css, .toast-lane): no content shows through
 * that bar, so a toast never covers the ticket, the positions or an order book, at any width or scroll. One shows at
 * a time, the most serious and then the newest; the others wait under it ("+2") and take its place when it goes, so
 * nothing moves when a toast comes, stacks or is dismissed. Focusing one, or opening it to read in full, pauses its
 * timer.
 *
 * Every toast is in the region from the moment it arrives (the waiting ones visually hidden), so a screen reader
 * hears each once; errors are alerts.
 */
export function Toasts() {
  const toasts = useSyncExternalStore(toastStore.subscribe, toastStore.get, emptyToasts);
  const top = topToast(toasts);
  const [expanded, setExpanded] = useState<number | null>(null);
  const open = expanded !== null && expanded === top?.id;
  const topId = top?.id ?? null;

  // Opened to read in full: it stays until closed (Escape, or the text again) or dismissed.
  useEffect(() => {
    if (!open || topId === null) return;
    toastStore.hold(topId, true);
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setExpanded(null);
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      toastStore.hold(topId, false);
    };
  }, [open, topId]);

  return (
    <div className="toast-lane" role="region" aria-label="Notifications" aria-live="polite" data-testid="toast-lane" data-count={toasts.length}>
      {toasts.map((t) =>
        t.id === top?.id ? (
          <ToastCard key={t.id} toast={t} waiting={toasts.length - 1} expanded={open} onExpand={() => setExpanded(open ? null : t.id)} />
        ) : (
          // Waiting under the one shown: read out on arrival, shown when its turn comes.
          <div key={t.id} className="toast-queued" role={t.tone === "error" ? "alert" : undefined}>
            <span>{t.title}</span>
            {t.body ? <span>. {t.body}</span> : null}
          </div>
        ),
      )}
    </div>
  );
}

function ToastCard({ toast: t, waiting, expanded, onExpand }: { toast: Toast; waiting: number; expanded: boolean; onExpand: () => void }) {
  const full = t.body ? `${t.title}. ${t.body}` : t.title;
  return (
    <div
      role={t.tone === "error" ? "alert" : undefined}
      className="toast"
      data-tone={t.tone}
      data-expanded={expanded}
      // Paused while focused (keyboard) or opened to read, not on a mere hover: a pointer resting over it on the way
      // to the header control beneath would otherwise keep it there for good.
      onFocus={() => toastStore.hold(t.id, true)}
      onBlur={(event) => {
        if (!expanded && !event.currentTarget.contains(event.relatedTarget as Node | null)) toastStore.hold(t.id, false);
      }}
    >
      <button type="button" className="toast-text" aria-expanded={expanded} title={expanded ? undefined : full} onClick={onExpand}>
        <span className="toast-title">{t.title}</span>
        {t.body ? <span className="toast-body num">{t.body}</span> : null}
      </button>
      {t.action ? (
        <AppLink route={t.action.route} params={t.action.params} className="toast-action" onClick={() => toastStore.dismiss(t.id)}>
          {t.action.label}
        </AppLink>
      ) : null}
      {waiting > 0 ? (
        <span className="toast-more num" aria-label={`${waiting} more notification${waiting === 1 ? "" : "s"}`} data-testid="toast-more">
          +{waiting}
        </span>
      ) : null}
      <button type="button" className="toast-close" aria-label="Dismiss notification" onClick={() => toastStore.dismiss(t.id)}>
        {"✕"}
      </button>
    </div>
  );
}
