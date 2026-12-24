import type { Metadata } from "next";
import PackingPage from "@/app/packing/packingPage";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Packing",
};

export default function Page() {
  return <PackingPage initialTab="lists" />;
}
