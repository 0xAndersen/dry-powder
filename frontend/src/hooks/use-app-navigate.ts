"use client";

import { useCallback } from "react";
import { useRouter } from "next/navigation";
import { hrefFor, stickyQuery, type Route } from "@/lib/nav";

/**
 * In-app navigation without a page load, in both builds. The static bundle's links are relative (`../trade/`), which
 * Next resolves against the page address, so this works under any sub-path; if a page's payload cannot be fetched,
 * Next falls back to an ordinary page load. Staying in the page keeps what lives in memory, above all an unlocked
 * passkey wallet, which a reload signs out by design.
 */
export function useAppNavigate(): { go: (route: Route, params?: Record<string, string | null>) => void; open: (href: string) => void } {
  const router = useRouter();
  const open = useCallback((href: string) => router.push(href), [router]);
  const go = useCallback(
    (route: Route, params: Record<string, string | null> = {}) => router.push(hrefFor(route, stickyQuery(new URLSearchParams(window.location.search), params))),
    [router],
  );
  return { go, open };
}
