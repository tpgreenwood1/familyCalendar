import { NextResponse } from "next/server";
import { requireSession } from "@/lib/authz";
import { packingPreviewQuerySchema } from "@/lib/schemas";
import { errorResponse } from "@/lib/api-errors";
import { familyToday, getPackingPreview } from "@/lib/packing";

/** GET /api/packing/preview?date=&mode=evening|morning -- { text } from formatPackingMessage
 * (docs/ASSISTANT_WEB.md §6.4). No LLM call. */
export async function GET(request: Request) {
  try {
    const ctx = await requireSession();
    const { searchParams } = new URL(request.url);
    const { date, mode } = packingPreviewQuerySchema.parse({
      date: searchParams.get("date") ?? undefined,
      mode: searchParams.get("mode") ?? undefined,
    });
    const text = await getPackingPreview(
      ctx.familyGroupId,
      date ?? (await familyToday(ctx.familyGroupId)),
      mode
    );
    return NextResponse.json({ text });
  } catch (error) {
    return errorResponse(error);
  }
}
