"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import type { AnchorHTMLAttributes, ReactNode } from "react";
import { hrefFor, stickyQuery, type Route } from "@/lib/nav";

type Props = Omit<AnchorHTMLAttributes<HTMLAnchorElement>, "href"> & {
  route: Route;
  /** Query parameters to add (or remove with null) on top of the ones that always carry over. */
  params?: Record<string, string | null>;
  children: ReactNode;
};

/**
 * In-app navigation that keeps deployment overrides and the watched account, and works under any sub-path. Client-side
 * in both builds: the static bundle's relative links (`../house/`) resolve against the page address and Next fetches
 * that page's exported payload (falling back to a normal load if it cannot), so a page change keeps the wallet, the
 * cached reads and an unlocked passkey instead of starting over.
 */
export function AppLink({ route, params, children, ...rest }: Props) {
  const searchParams = useSearchParams();
  const href = hrefFor(route, stickyQuery(new URLSearchParams(searchParams.toString()), params));
  return (
    <Link href={href} {...rest}>
      {children}
    </Link>
  );
}
