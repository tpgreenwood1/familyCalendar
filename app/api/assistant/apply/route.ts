import { NextResponse } from "next/server";
import { requireSession } from "@/lib/authz";
import { errorResponse } from "@/lib/api-errors";
import { actorFromSession } from "@/lib/assistant/actor";
import { UserFacingError } from "@/lib/assistant/ops";
import { applyBodySchema, applyForWeb } from "@/lib/assistant/web";
import { readJson } from "@/lib/assistant/webRoute";

/** Re-resolves the ticked (possibly edited) drafts and executes them all-or-nothing
 * (docs/ASSISTANT_WEB.md D3). 422 with per-draft errors, and nothing applied, if any fails. */
export const maxDuration = 60;

export async function POST(request: Request) {
  try {
    const ctx = await requireSession();
    const { drafts } = applyBodySchema.parse(await readJson(request));
    const actor = await actorFromSession(ctx);
    const result = await applyForWeb(actor, ctx, drafts);
    if (!result.ok) {
      return NextResponse.json(
        { error: "Some changes need fixing first. Nothing was changed.", drafts: result.errors },
        { status: 422 }
      );
    }
    return NextResponse.json({ batchId: result.batchId, summaries: result.summaries });
  } catch (error) {
    if (error instanceof UserFacingError) return NextResponse.json({ error: error.message }, { status: 422 });
    return errorResponse(error);
  }
}
