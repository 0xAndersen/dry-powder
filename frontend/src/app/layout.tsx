import type { Metadata, Viewport } from "next";
import { connection } from "next/server";
import { Suspense, type ReactNode } from "react";
import "@fontsource-variable/inter";
import "@fontsource-variable/archivo/wdth.css";
import "@fontsource/ibm-plex-mono/400.css";
import "@fontsource/ibm-plex-mono/500.css";
import "@fontsource/ibm-plex-mono/600.css";
import "./globals.css";
import { IS_STATIC_BUILD, rawNetworksFromEnv, readNetworks, type NetworkSetResult } from "@/lib/config";
import { ConfigGate } from "@/components/config-gate";
import { Shell } from "@/components/shell";

const SIMPLE_THEME_SCRIPT =
  `if(/\\/simple(\\/|\\.html)?$/.test(location.pathname))document.documentElement.dataset.ui="simple";` +
  // The trade widget (embed): Simple's palette, the host's theme=dark|light if it names one, a see-through page.
  `if(/\\/embed(\\/|\\.html)?$/.test(location.pathname)){var d=document.documentElement,t=new URLSearchParams(location.search).get("theme");d.dataset.ui="simple";d.dataset.embed="";if(t==="dark"||t==="light")d.dataset.theme=t}`;

export const metadata: Metadata = {
  title: { default: "Dry Powder", template: "%s | Dry Powder" },
  description: "Risk-first perpetuals on Arc, up to 1000x. See the most you can lose before you trade. Built for people and agents.",
  // The static bundle keeps every page one directory deep, so relative URLs work under any sub-path.
  icons: {
    icon: IS_STATIC_BUILD ? "../favicon.svg" : "/favicon.svg",
    apple: IS_STATIC_BUILD ? "../apple-touch-icon.png" : "/apple-touch-icon.png",
  },
  manifest: IS_STATIC_BUILD ? "../manifest.webmanifest" : "/manifest.webmanifest",
  appleWebApp: { capable: true, title: "Dry Powder", statusBarStyle: "black-translucent" },
  openGraph: {
    title: "Dry Powder",
    description: "Up to 1000x. See the most you can lose before you trade. Open perpetuals on Arc, built for people and AI agents.",
    images: [{ url: "https://0xandersen.github.io/dry-powder/og-card.png", width: 1200, height: 630 }],
  },
  twitter: { card: "summary_large_image", images: ["https://0xandersen.github.io/dry-powder/og-card.png"] },
};

export const viewport: Viewport = {
  themeColor: "#0d0f12",
  colorScheme: "dark",
  // Edge to edge on phones with a notch; the layout pads with env(safe-area-inset-*).
  viewportFit: "cover",
};

export default async function RootLayout({ children }: { children: ReactNode }) {
  // Server build: contract addresses come from the container environment on every request, never from the
  // build (LIVE_-prefixed variables name a live deployment). Static build: nothing is known here; the browser loads
  // config.json.
  let server: NetworkSetResult | null = null;
  if (!IS_STATIC_BUILD) {
    await connection();
    server = readNetworks(rawNetworksFromEnv(process.env));
  }

  return (
    <html lang="en">
      <head>
        {/* Simple mode's palette before first paint, so the page does not flash the terminal's ink. */}
        <script dangerouslySetInnerHTML={{ __html: SIMPLE_THEME_SCRIPT }} />
      </head>
      <body>
        <ConfigGate server={server}>
          <Suspense fallback={null}>
            <Shell>{children}</Shell>
          </Suspense>
        </ConfigGate>
      </body>
    </html>
  );
}
