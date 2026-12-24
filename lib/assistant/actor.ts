import type { AllowedSender } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import type { FamilyContext } from "@/lib/authz";

/**
 * Who the assistant is acting for, independent of channel (docs/ASSISTANT_WEB.md §7.1).
 * Telegram/WhatsApp senders come from the allowlist; the web assistant acts for the signed-in
 * user. `key` is what audit rows, pending actions and the rate limit are keyed on -- the
 * WhatsApp number, `tg:<id>`, or `web:<userId>` -- stored in the existing `wa_id` columns.
 */

export type AssistantChannel = "whatsapp" | "telegram" | "web";

export type AssistantActor = {
  key: string;
  channel: AssistantChannel;
  /** Display name for the prompt ("You are talking to: …"). */
  name: string;
  familyGroupId: number;
  userId: string | null;
};

/** Most changes one message may propose (docs/ASSISTANT_WEB.md §7.2). A pasted school
 * newsletter is legitimately long, and on the web every item is reviewed individually. */
const MAX_CHANGES: Record<AssistantChannel, number> = { whatsapp: 5, telegram: 5, web: 15 };

export function maxChangesPerMessage(actor: Pick<AssistantActor, "channel">): number {
  return MAX_CHANGES[actor.channel];
}

export function actorFromSender(sender: AllowedSender): AssistantActor {
  return {
    key: sender.waId,
    channel: sender.waId.startsWith("tg:") ? "telegram" : "whatsapp",
    name: sender.name,
    familyGroupId: sender.familyGroupId,
    userId: sender.userId,
  };
}

/** The web actor for a signed-in session. Named as their roster card if they have one
 * (that's how the family refers to them), else their account name. */
export async function actorFromSession(ctx: FamilyContext): Promise<AssistantActor> {
  const member = await prisma.familyMember.findFirst({
    where: { familyGroupId: ctx.familyGroupId, linkedUserId: ctx.user.id },
    select: { name: true },
  });
  return {
    key: `web:${ctx.user.id}`,
    channel: "web",
    name: member?.name ?? ctx.user.name,
    familyGroupId: ctx.familyGroupId,
    userId: ctx.user.id,
  };
}
