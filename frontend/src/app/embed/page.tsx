import type { Metadata } from "next";
import { EmbedScreen } from "@/components/embed/embed-screen";

export const metadata: Metadata = { title: "Trade widget", robots: { index: false } };

/** The trade widget other sites frame (public/widget.js, docs/widget.md): one market, no header or menus. */
export default function EmbedPage() {
  return <EmbedScreen />;
}
