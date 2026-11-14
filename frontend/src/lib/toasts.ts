import type { Route } from "./nav";

/** A link the toast offers, e.g. to the profile of a trader you follow. */
export type ToastAction = { label: string; route: Route; params?: Record<string, string | null> };

export type Toast = {
  id: number;
  tone: "info" | "ok" | "warn" | "error";
  title: string;
  body?: string;
  action?: ToastAction;
  /** Unix ms after which it disappears (later while it is held). */
  expires: number;
};

/** At most this many toasts are kept; the oldest goes first. */
const KEEP = 5;

let nextId = 1;
let toasts: Toast[] = [];
const listeners = new Set<() => void>();
/** Each toast's expiry timer, and the time it has left while held (focused or opened to read). */
const timers = new Map<number, { handle: ReturnType<typeof setTimeout> | null; left: number; held: boolean }>();

function emit(): void {
  for (const listener of listeners) listener();
}

function arm(id: number, ms: number): void {
  const t = timers.get(id);
  if (!t) return;
  if (t.handle) clearTimeout(t.handle);
  t.handle = setTimeout(() => toastStore.dismiss(id), ms);
}

export const toastStore = {
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  get: (): Toast[] => toasts,
  dismiss(id: number): void {
    const t = timers.get(id);
    if (t?.handle) clearTimeout(t.handle);
    timers.delete(id);
    const next = toasts.filter((x) => x.id !== id);
    if (next.length === toasts.length) return;
    toasts = next;
    emit();
  },
  /** Pauses a toast's expiry while the trader reads it (true), and gives it its remaining time back after (false). */
  hold(id: number, held: boolean): void {
    const t = timers.get(id);
    const toastNow = toasts.find((x) => x.id === id);
    if (!t || !toastNow || t.held === held) return;
    t.held = held;
    if (held) {
      if (t.handle) clearTimeout(t.handle);
      t.handle = null;
      t.left = Math.max(0, toastNow.expires - Date.now());
    } else {
      // At least a moment to move away before it goes.
      const left = Math.max(t.left, 1_500);
      toasts = toasts.map((x) => (x.id === id ? { ...x, expires: Date.now() + left } : x));
      arm(id, left);
      emit();
    }
  },
};

const EMPTY: Toast[] = [];
export const emptyToasts = (): Toast[] => EMPTY;

export function toast(tone: Toast["tone"], title: string, body?: string, ttlMs = 7_000, action?: ToastAction): void {
  const id = nextId++;
  const dropped = toasts.slice(0, Math.max(0, toasts.length - (KEEP - 1)));
  for (const d of dropped) {
    const t = timers.get(d.id);
    if (t?.handle) clearTimeout(t.handle);
    timers.delete(d.id);
  }
  toasts = [...toasts.slice(-(KEEP - 1)), { id, tone, title, body, action, expires: Date.now() + ttlMs }];
  timers.set(id, { handle: null, left: ttlMs, held: false });
  arm(id, ttlMs);
  emit();
}

const RANK: Record<Toast["tone"], number> = { error: 3, warn: 2, ok: 1, info: 0 };

/**
 * The toast the lane shows: the most serious, then the newest. One at a time, in a place kept for it, so a toast never
 * moves another or anything on the page; the rest wait under it and the next shows when it is dismissed or expires.
 */
export function topToast(list: readonly Toast[]): Toast | null {
  let best: Toast | null = null;
  for (const t of list) if (!best || RANK[t.tone] > RANK[best.tone] || (RANK[t.tone] === RANK[best.tone] && t.id > best.id)) best = t;
  return best;
}
