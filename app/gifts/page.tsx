import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { getCurrentUser, getFamilyMembership, type FamilyContext } from "@/lib/authz";
import { listGifts, type GiftListsDTO } from "@/lib/gifts";
import GiftLists from "@/components/GiftLists";
import Header from "@/components/Header";
import Footer from "@/components/Footer";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Gifts",
};

async function getGiftsData(ctx: FamilyContext): Promise<{ lists?: GiftListsDTO; error?: string }> {
  try {
    return { lists: await listGifts(ctx) };
  } catch {
    return { error: "Could not connect to database" };
  }
}

export default async function GiftsPage() {
  const user = await getCurrentUser();
  if (!user) redirect("/login");

  const membership = await getFamilyMembership(user.id);
  if (!membership) redirect("/family-setup");

  const { lists, error } = await getGiftsData({ user, familyGroupId: membership.familyGroupId });

  return (
    <div className="flex min-h-screen flex-col bg-gray-950">
      <Header />
      <main className="flex flex-1 flex-col items-center px-6 py-16">
        <h1 className="text-3xl font-light tracking-widest text-white">Gifts</h1>
        {error && <p className="mt-4 text-sm text-gray-500">{error}</p>}
        <div className="mt-10 w-full max-w-6xl">
          <GiftLists viewerId={user.id} initialLists={lists} />
        </div>
      </main>
      <Footer />
    </div>
  );
}
