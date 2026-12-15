import { prisma } from "@/lib/prisma";
import type { FamilyContext } from "@/lib/authz";
import { ApiError } from "@/lib/api-errors";

/** Wall tablet announcements (docs/ASSISTANT.md §1), written by the reminder tick. */
export type AnnouncementDTO = { id: string; text: string; speakAt: string };

/** How long an unacknowledged announcement stays on the wall -- yesterday's morning digest
 * shouldn't greet the family the next evening if nobody tapped it. */
const STALE_AFTER_MS = 12 * 60 * 60 * 1000;

export async function listDueAnnouncements(ctx: FamilyContext, now = new Date()): Promise<AnnouncementDTO[]> {
  const rows = await prisma.announcement.findMany({
    where: {
      familyGroupId: ctx.familyGroupId,
      ackedAt: null,
      speakAt: { lte: now, gte: new Date(now.getTime() - STALE_AFTER_MS) },
    },
    orderBy: { speakAt: "asc" },
    take: 10,
  });
  return rows.map((r) => ({ id: r.id, text: r.text, speakAt: r.speakAt.toISOString() }));
}

export async function ackAnnouncement(ctx: FamilyContext, id: string): Promise<void> {
  const result = await prisma.announcement.updateMany({
    where: { id, familyGroupId: ctx.familyGroupId },
    data: { ackedAt: new Date() },
  });
  if (result.count === 0) throw new ApiError(404, "not found");
}
