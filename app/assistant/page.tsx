import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { getCurrentUser, getFamilyMembership } from "@/lib/authz";
import { prisma } from "@/lib/prisma";
import { rosterMemberSelect, type RosterMember } from "@/lib/rosterMember";
import AssistantChat from "@/components/AssistantChat";
import Header from "@/components/Header";
import Footer from "@/components/Footer";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Assistant",
};

async function getRoster(familyGroupId: number): Promise<{ members: RosterMember[]; error?: string }> {
  try {
    const members = await prisma.familyMember.findMany({
      where: { familyGroupId, active: true },
      select: rosterMemberSelect,
      orderBy: [{ role: "asc" }, { createdAt: "asc" }],
    });
    return { members };
  } catch {
    return { members: [], error: "Could not connect to database" };
  }
}

export default async function AssistantPage() {
  const user = await getCurrentUser();
  if (!user) redirect("/login");

  const membership = await getFamilyMembership(user.id);
  if (!membership) redirect("/family-setup");

  const { members, error } = await getRoster(membership.familyGroupId);

  return (
    <div className="flex min-h-screen flex-col bg-gray-950">
      <Header />
      <main className="flex flex-1 flex-col items-center px-6 py-16">
        <h1 className="text-3xl font-light tracking-widest text-white">Assistant</h1>
        <p className="mt-3 text-center text-gray-400">
          Paste a school email, a booking or a recipe and I&apos;ll turn it into calendar events, to-dos, shopping and
          packing. You check everything before it&apos;s added.
        </p>
        <Link href="/assistant/memory" className="mt-2 text-sm text-gray-400 hover:text-white">
          Memory →
        </Link>
        {error && <p className="mt-4 text-sm text-gray-500">{error}</p>}
        <div className="mt-10 w-full px-4">
          <AssistantChat members={members} />
        </div>
      </main>
      <Footer />
    </div>
  );
}
