"use client";

import { usePathname } from "next/navigation";
import { useLocalStore } from "@/hooks/use-local-store";
import { currentRoute } from "@/lib/nav";
import { uiMode, type UiMode } from "@/lib/ui-mode";

/**
 * The mode in use: the one chosen with the Simple/Advanced switch or, before any choice, Simple (a first visit
 * lands there, unasked), except on the Advanced terminal's own pages. Read this, not the stored choice, to ask
 * "is this trader in Simple?": the choice stays empty until the switch is used.
 */
export function useUiMode(): UiMode {
  const [stored] = useLocalStore(uiMode);
  const route = currentRoute(usePathname());
  return stored ?? (route === "trade" || route === "charts" ? "advanced" : "simple");
}
