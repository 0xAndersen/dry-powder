"use client";

import { useEffect, useState, type ReactNode } from "react";
import { usePathname } from "next/navigation";
import { AlertWatcher } from "@/components/alert-watcher";
import { Header } from "@/components/header";
import { CommandPalette } from "@/components/command-palette";
import { FollowWatcher } from "@/components/follow-watcher";
import { MobileNav } from "@/components/mobile-nav";
import { ReferralCapture } from "@/components/referral/referral";
import { RetentionLayer } from "@/components/retention/retention-layer";
import { ServiceWorkerManager } from "@/components/pwa";
import { RiskWatcher } from "@/components/risk-watcher";
import { SiteFooter } from "@/components/site-footer";
import { Toasts } from "@/components/toasts";
import { FramedNotice } from "@/components/frame-guard";
import { framing } from "@/lib/framing";
import { currentRoute } from "@/lib/nav";

/**
 * Everything below the providers is live chain and wallet state, none of which exists on the server. The shell
 * therefore renders after mount: the server (and the static export) ship only the frame, and there is no
 * hydration to get out of step with data that arrived in the meantime.
 */
export function Shell({ children }: { children: ReactNode }) {
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  // Simple mode is a different room: its own palette (on the root, so portals follow) and its own chrome. The trade
  // widget (embed, framed by other sites) wears the same palette and no chrome at all.
  const route = currentRoute(usePathname() ?? "");
  const simple = route === "simple" || route === "embed";
  useEffect(() => {
    const root = document.documentElement;
    if (simple) root.dataset.ui = "simple";
    else delete root.dataset.ui;
    const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    if (meta) meta.content = getComputedStyle(root).getPropertyValue("--color-bg").trim() || meta.content;
  }, [simple]);

  if (!mounted) {
    return (
      <>
        {simple ? null : <div className="h-12 border-b border-line" />}
        <main className="mx-auto flex h-64 w-full max-w-[1760px] items-center justify-center gap-2 text-muted" role="status">
          <span className="spinner" aria-hidden="true" /> Loading
        </main>
      </>
    );
  }

  // Another site framing the app could lay a disguise over it and steer clicks into trades (lib/framing.ts): only the
  // trade widget runs in its frames, and it confirms instant trades with a deliberate second click.
  if (route !== "embed" && framing() === "cross-origin") return <FramedNotice />;

  if (route === "embed") {
    // Only the card and the referral capture: no menus, alerts, notifications, palette or service worker in a frame.
    return (
      <>
        <main id="main" className="embed-main">
          {children}
        </main>
        <ReferralCapture />
      </>
    );
  }

  return (
    <>
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:absolute focus:left-3 focus:top-3 focus:z-50 focus:bg-raised focus:px-3 focus:py-2"
      >
        Skip to content
      </a>
      {simple ? (
        <main id="main" className="simple-main">
          {children}
        </main>
      ) : (
        <>
          <Header />
          <main id="main" className="app-main mx-auto w-full max-w-[1760px] px-2 pt-2 sm:px-3">
            {children}
            {/* Inside main, so the room main keeps for the phone tab bar stays below it. */}
            <SiteFooter />
          </main>
          <MobileNav />
        </>
      )}
      <ServiceWorkerManager />
      <ReferralCapture />
      <AlertWatcher />
      <RiskWatcher />
      <FollowWatcher />
      <RetentionLayer />
      <CommandPalette />
      <Toasts />
    </>
  );
}
