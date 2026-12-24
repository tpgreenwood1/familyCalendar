import { NextResponse } from "next/server";
import { requireSession } from "@/lib/authz";
import { errorResponse } from "@/lib/api-errors";
import { actorFromSession } from "@/lib/assistant/actor";
import { UserFacingError } from "@/lib/assistant/ops";
import { undoBodySchema, undoForWeb } from "@/lib/assistant/web";
import { readJson } from "@/lib/assistant/webRoute";

/** Undoes one of the signed-in user's own assistant batches from the last 24 hours. */
export const maxDuration = 60;

export async function POST(request: Request) {
  try {
    const ctx = await requireSession();
    const { batchId } = undoBodySchema.parse(await readJson(request));
    const actor = await actorFromSession(ctx);
    return NextResponse.json(await undoForWeb(actor, ctx, batchId));
  } catch (error) {
    if (error instanceof UserFacingError) return NextResponse.json({ error: error.message }, { status: 422 });
    return errorResponse(error);
  }
}
