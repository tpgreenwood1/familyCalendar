import { prisma } from "@/lib/prisma";

/** Per-sender inbound limit (docs/ASSISTANT.md "Hardening"): bounds LLM spend and stops a
 * runaway loop (e.g. two bots replying to each other) from hammering the calendar. */
export const RATE_WINDOW_MS = 10 * 60 * 1000;

export function rateLimit(): number {
  const parsed = Number(process.env.ASSISTANT_RATE_LIMIT ?? 20);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 20;
}

export type RateDecision = "ok" | "limited_notify" | "limited_silent";

/** `count` includes the message being processed. The first message over the limit gets a
 * polite reply; later ones are dropped silently so the limit can't itself cause spam. */
export function decideRate(count: number, limit: number): RateDecision {
  if (count <= limit) return "ok";
  return count === limit + 1 ? "limited_notify" : "limited_silent";
}

export async function checkRateLimit(waId: string): Promise<RateDecision> {
  const count = await prisma.waMessage.count({
    where: { waId, direction: "in", createdAt: { gte: new Date(Date.now() - RATE_WINDOW_MS) } },
  });
  return decideRate(count, rateLimit());
}
