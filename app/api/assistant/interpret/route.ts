import { NextResponse } from "next/server";
import { requireSession } from "@/lib/authz";
import { ApiError, errorResponse } from "@/lib/api-errors";
import { actorFromSession } from "@/lib/assistant/actor";
import { checkRateLimit } from "@/lib/assistant/rateLimit";
import { interpretBodySchema, interpretForWeb } from "@/lib/assistant/web";
import { readJson } from "@/lib/assistant/webRoute";

/** One LLM call: pasted document and/or typed message -> reviewable drafts (docs/ASSISTANT_WEB.md
 * §8.1). Nothing is changed and nothing from the request body is stored or logged (D8). */
export const maxDuration = 60;

export async function POST(request: Request) {
  try {
    const ctx = await requireSession();
    const body = interpretBodySchema.parse(await readJson(request));
    const actor = await actorFromSession(ctx);
    if ((await checkRateLimit(actor.key)) !== "ok") {
      throw new ApiError(429, "You're sending requests faster than I can keep up. Please wait a few minutes and try again.");
    }
    return NextResponse.json(await interpretForWeb(actor, ctx, body));
  } catch (error) {
    return errorResponse(error);
  }
}
