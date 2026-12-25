import { NextResponse } from "next/server";
import { requireSession, requireCan } from "@/lib/authz";
import { giftPersonUpdateSchema } from "@/lib/schemas";
import { ApiError, errorResponse } from "@/lib/api-errors";
import { updateGiftPerson, deleteGiftPerson } from "@/lib/gifts";

function parseId(raw: string): number {
  const id = Number(raw);
  if (!Number.isInteger(id)) throw new ApiError(400, "invalid id");
  return id;
}

export async function PATCH(request: Request, { params }: { params: { id: string } }) {
  try {
    const ctx = await requireSession();
    requireCan(ctx, "gift.manage");
    const id = parseId(params.id);
    await updateGiftPerson(ctx, id, giftPersonUpdateSchema.parse(await request.json()));
    return NextResponse.json({ success: true });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function DELETE(_request: Request, { params }: { params: { id: string } }) {
  try {
    const ctx = await requireSession();
    requireCan(ctx, "gift.manage");
    await deleteGiftPerson(ctx, parseId(params.id));
    return NextResponse.json({ success: true });
  } catch (error) {
    return errorResponse(error);
  }
}
