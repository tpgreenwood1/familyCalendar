import { NextResponse } from "next/server";
import { requireSession, requireCan } from "@/lib/authz";
import { giftPersonCreateSchema } from "@/lib/schemas";
import { errorResponse } from "@/lib/api-errors";
import { createGiftPerson } from "@/lib/gifts";

/** Adds someone outside the family. Re-adding an existing name returns that person. */
export async function POST(request: Request) {
  try {
    const ctx = await requireSession();
    requireCan(ctx, "gift.manage");
    const { name } = giftPersonCreateSchema.parse(await request.json());
    return NextResponse.json(await createGiftPerson(ctx, name), { status: 201 });
  } catch (error) {
    return errorResponse(error);
  }
}
