import { redirect } from "next/navigation";
import { getCurrentUser, getFamilyMembership, type FamilyContext } from "@/lib/authz";
import { prisma } from "@/lib/prisma";
import {
  familyToday,
  getPackingList,
  listPackingRules,
  todayInZone,
  type PackingList,
  type PackingRuleDTO,
} from "@/lib/packing";
import { rosterMemberSelect, type RosterMember } from "@/lib/rosterMember";
import PackingBoard from "@/components/PackingBoard";
import Header from "@/components/Header";
import Footer from "@/components/Footer";

async function getPackingPageData(ctx: FamilyContext): Promise<{
  today: string;
  members: RosterMember[];
  list: PackingList | null;
  rules: PackingRuleDTO[];
  error?: string;
}> {
  try {
    const today = await familyToday(ctx.familyGroupId);
    const [members, list, rules] = await Promise.all([
      prisma.familyMember.findMany({
        where: { familyGroupId: ctx.familyGroupId, active: true },
        select: rosterMemberSelect,
        orderBy: [{ role: "asc" }, { createdAt: "asc" }],
      }),
      getPackingList(ctx.familyGroupId, today),
      listPackingRules(ctx),
    ]);
    // Same Date -> ISO string shape the client sees from fetch() (see app/occasions/page.tsx).
    return JSON.parse(JSON.stringify({ today, members, list, rules }));
  } catch {
    return {
      today: todayInZone("Europe/London"),
      members: [],
      list: null,
      rules: [],
      error: "Could not connect to database",
    };
  }
}

/** Shared by /packing and /packing/rules, which differ only in the tab shown first. */
export default async function PackingPage({ initialTab }: { initialTab: "lists" | "rules" }) {
  const user = await getCurrentUser();
  if (!user) redirect("/login");

  const membership = await getFamilyMembership(user.id);
  if (!membership) redirect("/family-setup");

  const { today, members, list, rules, error } = await getPackingPageData({
    user,
    familyGroupId: membership.familyGroupId,
  });

  return (
    <div className="flex min-h-screen flex-col bg-gray-950">
      <Header />
      <main className="flex flex-1 flex-col items-center px-6 py-16">
        <h1 className="text-3xl font-light tracking-widest text-white">Packing</h1>
        {error && <p className="mt-4 text-sm text-gray-500">{error}</p>}
        <div className="mt-10 w-full max-w-6xl px-4">
          <PackingBoard
            today={today}
            members={members}
            initialList={list}
            initialRules={rules}
            initialTab={initialTab}
          />
        </div>
      </main>
      <Footer />
    </div>
  );
}
