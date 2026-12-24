import type { Metadata } from "next";
import PackingPage from "@/app/packing/packingPage";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Packing Rules",
};

export default function Page() {
  return <PackingPage initialTab="rules" />;
}
