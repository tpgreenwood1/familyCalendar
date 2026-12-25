import { NextResponse } from "next/server";
import { requireSession, requireCan } from "@/lib/authz";
import { giftIdeaCreateSchema } from "@/lib/schemas";
import { errorResponse } from "@/lib/api-errors";
import { addGiftIdeas } from "@/lib/gifts";

export async function POST(request: Request) {
  try {
    const ctx = await requireSession();
    requireCan(ctx, "gift.manage");
    const { personId, ...idea } = giftIdeaCreateSchema.parse(await request.json());
    const { ideaIds } = await addGiftIdeas(ctx, { personId }, [idea]);
    return NextResponse.json({ id: ideaIds[0] }, { status: 201 });
  } catch (error) {
    return errorResponse(error);
  }
}
