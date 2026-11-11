import type { Metadata } from "next";
import { SolvencyScreen } from "@/components/solvency/solvency-screen";

export const metadata: Metadata = {
  title: "Solvency",
  description: "Can the Dry Powder vault pay every winner? Coverage of the worst case, exposure and reserves, live from the chain, each figure checkable.",
};

export default function SolvencyPage() {
  return <SolvencyScreen />;
}
