import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { getCurrentUser, getFamilyMembership, type FamilyContext } from "@/lib/authz";
import { prisma } from "@/lib/prisma";
import { listMemories, type AssistantMemoryDTO } from "@/lib/assistantMemory";
import { rosterMemberSelect, type RosterMember } from "@/lib/rosterMember";
import AssistantMemoryManager from "@/components/AssistantMemoryManager";
import Header from "@/components/Header";
import Footer from "@/components/Footer";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Assistant Memory",
};

async function getMemoryData(
  ctx: FamilyContext
): Promise<{ memories: AssistantMemoryDTO[]; members: RosterMember[]; error?: string }> {
  try {
    const [memories, members] = await Promise.all([
      listMemories(ctx),
      prisma.familyMember.findMany({
        where: { familyGroupId: ctx.familyGroupId, active: true },
        select: rosterMemberSelect,
        orderBy: [{ role: "asc" }, { createdAt: "asc" }],
      }),
    ]);
    // Same Date -> ISO string shape the client sees from fetch() (see app/occasions/page.tsx).
    return JSON.parse(JSON.stringify({ memories, members }));
  } catch {
    return { memories: [], members: [], error: "Could not connect to database" };
  }
}

export default async function AssistantMemoryPage() {
  const user = await getCurrentUser();
  if (!user) redirect("/login");

  const membership = await getFamilyMembership(user.id);
  if (!membership) redirect("/family-setup");

  const { memories, members, error } = await getMemoryData({
    user,
    familyGroupId: membership.familyGroupId,
  });

  return (
    <div className="flex min-h-screen flex-col bg-gray-950">
      <Header />
      <main className="flex flex-1 flex-col items-center px-6 py-16">
        <h1 className="text-3xl font-light tracking-widest text-white">Assistant Memory</h1>
        <Link href="/packing/rules" className="mt-3 text-sm text-gray-400 hover:text-white">
          Packing rules live on the Packing page →
        </Link>
        {error && <p className="mt-4 text-sm text-gray-500">{error}</p>}
        <div className="mt-10 w-full max-w-6xl px-4">
          <AssistantMemoryManager initialMemories={memories} members={members} />
        </div>
      </main>
      <Footer />
    </div>
  );
}
