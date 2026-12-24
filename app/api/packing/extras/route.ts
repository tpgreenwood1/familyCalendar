import { NextResponse } from "next/server";
import { requireSession, requireCan } from "@/lib/authz";
import { packingExtraCreateSchema } from "@/lib/schemas";
import { errorResponse } from "@/lib/api-errors";
import { createPackingExtras } from "@/lib/packing";

/** POST /api/packing/extras -- one-off lines for a date, one row per member per item (§5.2). */
export async function POST(request: Request) {
  try {
    const ctx = await requireSession();
    requireCan(ctx, "packing.manage");

    const input = packingExtraCreateSchema.parse(await request.json());
    const extras = await createPackingExtras(ctx, input);

    return NextResponse.json(extras, { status: 201 });
  } catch (error) {
    return errorResponse(error);
  }
}
