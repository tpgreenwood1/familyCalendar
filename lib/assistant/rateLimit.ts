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

/**
 * Web actors (`web:<userId>`) send no wa_messages rows -- pasted documents and typed messages
 * are deliberately never stored (docs/ASSISTANT_WEB.md D8) -- so they're counted here instead:
 * an in-memory sliding window of request timestamps per actor key, nothing else.
 *
 * Limitation: the window lives in one server instance's memory. On Vercel each warm function
 * instance keeps its own window and a cold start resets it, so the effective limit can be a
 * few times ASSISTANT_RATE_LIMIT under load. That's acceptable for its job here (bounding LLM
 * spend from a signed-in family member, not stopping an attacker); a shared store would need
 * a new table or service.
 */
const webWindows = new Map<string, number[]>();

export function checkWebRateLimit(actorKey: string, now = Date.now()): RateDecision {
  const since = now - RATE_WINDOW_MS;
  const hits = (webWindows.get(actorKey) ?? []).filter((t) => t > since);
  hits.push(now);
  webWindows.set(actorKey, hits);
  // Keep the map from growing without bound across many actors.
  if (webWindows.size > 1000) {
    for (const [key, times] of Array.from(webWindows)) {
      if (times[times.length - 1] <= since) webWindows.delete(key);
    }
  }
  return decideRate(hits.length, rateLimit());
}

/** Test helper. */
export function resetWebRateLimit(): void {
  webWindows.clear();
}

/** `actorKey` is AssistantActor.key (lib/assistant/actor.ts): a WhatsApp number, `tg:<id>` or
 * `web:<userId>` (counted in memory, see checkWebRateLimit). */
export async function checkRateLimit(actorKey: string): Promise<RateDecision> {
  if (actorKey.startsWith("web:")) return checkWebRateLimit(actorKey);
  const count = await prisma.waMessage.count({
    where: { waId: actorKey, direction: "in", createdAt: { gte: new Date(Date.now() - RATE_WINDOW_MS) } },
  });
  return decideRate(count, rateLimit());
}
