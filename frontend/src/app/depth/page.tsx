import type { Metadata } from "next";
import { DepthScreen } from "@/components/depth/depth-screen";

export const metadata: Metadata = { title: "Market depth" };

export default function DepthPage() {
  return <DepthScreen />;
}
