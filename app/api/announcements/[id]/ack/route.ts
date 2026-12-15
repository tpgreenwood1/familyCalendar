import { NextResponse } from "next/server";
import { z } from "zod";
import { requireSession } from "@/lib/authz";
import { ApiError, errorResponse } from "@/lib/api-errors";
import { ackAnnouncement } from "@/lib/announcements";

export async function POST(_request: Request, { params }: { params: { id: string } }) {
  try {
    const ctx = await requireSession();
    const id = z.uuid().safeParse(params.id);
    if (!id.success) throw new ApiError(400, "invalid id");
    await ackAnnouncement(ctx, id.data);
    return NextResponse.json({ ok: true });
  } catch (error) {
    return errorResponse(error);
  }
}
