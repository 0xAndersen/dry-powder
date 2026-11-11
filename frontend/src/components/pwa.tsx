"use client";

import { useEffect, useRef, useState } from "react";
import { IS_STATIC_BUILD } from "@/lib/config";
import { staticBaseUrl } from "@/lib/nav";

/**
 * How long after the page loaded a newly installed worker still counts as "this deployment". Pages are fetched
 * network-first, so a page this fresh already is the new version: its worker takes over without a word. A worker
 * found later (the app came back to the foreground after a deployment) means the page is the older one.
 */
const FRESH_MS = 60_000;

/**
 * Registers the service worker (static builds only). A first visit, or any page just loaded from the network,
 * updates silently; the reload banner appears only for a page that has been open across a new deployment, and the
 * page reloads only when the trader taps Reload, never under someone in the middle of signing in.
 * Skipped under automation so test runs never see a cached shell.
 */
export function ServiceWorkerManager() {
  const [waiting, setWaiting] = useState<ServiceWorker | null>(null);
  const reloadAsked = useRef(false);

  useEffect(() => {
    if (!IS_STATIC_BUILD || typeof navigator === "undefined" || !("serviceWorker" in navigator) || navigator.webdriver) return;
    if (!window.isSecureContext) return;
    const base = staticBaseUrl(window.location);
    const loadedAt = Date.now();
    let cancelled = false;
    let reloading = false;

    // The first worker claiming a first visit, or a silent update, also fires this: only a tapped Reload reloads.
    const onControllerChange = () => {
      if (!reloadAsked.current || reloading) return;
      reloading = true;
      window.location.reload();
    };
    navigator.serviceWorker.addEventListener("controllerchange", onControllerChange);

    const offer = (worker: ServiceWorker) => {
      if (Date.now() - loadedAt < FRESH_MS) worker.postMessage("skip-waiting");
      else setWaiting(worker);
    };

    let onVisible: (() => void) | null = null;
    navigator.serviceWorker
      .register(new URL("sw.js", base).toString(), { scope: base })
      .then((registration) => {
        if (cancelled) return;
        // A worker that installed while an older one controls the page waits until it is told to take over.
        if (registration.waiting && navigator.serviceWorker.controller) offer(registration.waiting);
        registration.addEventListener("updatefound", () => {
          const installing = registration.installing;
          installing?.addEventListener("statechange", () => {
            if (installing.state === "installed" && navigator.serviceWorker.controller) offer(installing);
          });
        });
        // Look for a new deployment when the app comes back to the foreground.
        onVisible = () => {
          if (document.visibilityState === "visible") void registration.update().catch(() => undefined);
        };
        document.addEventListener("visibilitychange", onVisible);
      })
      .catch(() => undefined);

    return () => {
      cancelled = true;
      navigator.serviceWorker.removeEventListener("controllerchange", onControllerChange);
      if (onVisible) document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  if (!waiting) return null;
  return (
    <div className="update-banner" role="status" data-testid="update-banner">
      <span className="min-w-0 flex-1 text-[0.8125rem]">A new version of Dry Powder is ready.</span>
      <button
        type="button"
        className="btn btn-sm btn-primary"
        onClick={() => {
          reloadAsked.current = true;
          waiting.postMessage("skip-waiting");
        }}
      >
        Reload
      </button>
      <button type="button" className="btn btn-sm btn-ghost" onClick={() => setWaiting(null)} aria-label="Later">
        Later
      </button>
    </div>
  );
}
