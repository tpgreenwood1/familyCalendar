import type { AllowedSender } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import type { FamilyContext } from "@/lib/authz";

export function getAllowedSender(waId: string): Promise<AllowedSender | null> {
  return prisma.allowedSender.findUnique({ where: { waId } });
}

/**
 * The FamilyContext the assistant acts as for a sender, so it can reuse the same domain
 * functions (lib/calendar.ts, lib/shopping.ts) the web UI uses. CalendarEvent.createdBy
 * needs a real User: the sender's linked user if set, otherwise any adult in the family.
 * That fallback is a stand-in, not who is asking: it's flagged as identityUnknown.
 * Takes an AllowedSender or an AssistantActor (lib/assistant/actor.ts) -- both carry these.
 */
export async function contextForSender(
  sender: Pick<AllowedSender, "familyGroupId" | "userId">
): Promise<FamilyContext> {
  const membership = await prisma.familyMembership.findFirst({
    where: {
      familyGroupId: sender.familyGroupId,
      ...(sender.userId ? { userId: sender.userId } : {}),
    },
    include: { user: true },
    orderBy: { createdAt: "asc" },
  });
  if (!membership) {
    throw new Error(`No family membership found for allowed sender in family ${sender.familyGroupId}`);
  }
  const { user } = membership;
  return {
    user: { id: user.id, email: user.email, name: user.name },
    familyGroupId: sender.familyGroupId,
    ...(sender.userId ? {} : { identityUnknown: true }),
  };
}
