import { NextResponse } from "next/server";
import { requireSession } from "@/lib/authz";
import { errorResponse } from "@/lib/api-errors";
import { listGifts } from "@/lib/gifts";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const ctx = await requireSession();
    return NextResponse.json(await listGifts(ctx));
  } catch (error) {
    return errorResponse(error);
  }
}
