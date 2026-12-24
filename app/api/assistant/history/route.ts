import { NextResponse } from "next/server";
import { requireSession } from "@/lib/authz";
import { errorResponse } from "@/lib/api-errors";
import { actorFromSession } from "@/lib/assistant/actor";
import { listRecentBatches } from "@/lib/assistant/web";

/** The family's recent assistant changes across web, Telegram and WhatsApp. */
export const maxDuration = 60;

export async function GET() {
  try {
    const ctx = await requireSession();
    const actor = await actorFromSession(ctx);
    return NextResponse.json(await listRecentBatches(actor));
  } catch (error) {
    return errorResponse(error);
  }
}
