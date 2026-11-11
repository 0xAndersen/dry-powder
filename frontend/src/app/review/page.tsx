import type { Metadata } from "next";
import { ReviewScreen } from "@/components/retention/review-screen";

export const metadata: Metadata = {
  title: "Your week",
  description: "A two-minute weekly review of your trades: net result after fees, trades with a stop, the biggest loss, time spent and one thing to try next week.",
};

export default function ReviewPage() {
  return <ReviewScreen />;
}
