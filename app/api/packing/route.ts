import { NextResponse } from "next/server";
import { requireSession } from "@/lib/authz";
import { packingListQuerySchema } from "@/lib/schemas";
import { errorResponse } from "@/lib/api-errors";
import { familyToday, getPackingList } from "@/lib/packing";

/** GET /api/packing?date=YYYY-MM-DD -- the computed PackingList (docs/ASSISTANT_WEB.md §6.1);
 * date defaults to today in the family's timezone. */
export async function GET(request: Request) {
  try {
    const ctx = await requireSession();
    const { searchParams } = new URL(request.url);
    const { date } = packingListQuerySchema.parse({ date: searchParams.get("date") ?? undefined });
    const list = await getPackingList(ctx.familyGroupId, date ?? (await familyToday(ctx.familyGroupId)));
    return NextResponse.json(list);
  } catch (error) {
    return errorResponse(error);
  }
}
