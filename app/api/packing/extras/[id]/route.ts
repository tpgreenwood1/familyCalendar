import { NextResponse } from "next/server";
import { requireSession, requireCan } from "@/lib/authz";
import { ApiError, errorResponse } from "@/lib/api-errors";
import { deletePackingExtras } from "@/lib/packing";

export async function DELETE(
  request: Request,
  { params }: { params: { id: string } }
) {
  try {
    const ctx = await requireSession();
    requireCan(ctx, "packing.manage");

    const id = Number(params.id);
    if (Number.isNaN(id)) {
      throw new ApiError(400, "invalid id");
    }

    await deletePackingExtras(ctx, [id]);

    return NextResponse.json({ success: true });
  } catch (error) {
    return errorResponse(error);
  }
}
