import { NextResponse } from "next/server";
import { requireSession } from "@/lib/authz";
import { errorResponse } from "@/lib/api-errors";
import { listDueAnnouncements } from "@/lib/announcements";

export const dynamic = "force-dynamic";

/** Polled every 30s by the wall tablet (components/AnnouncementBanner.tsx). */
export async function GET() {
  try {
    const ctx = await requireSession();
    return NextResponse.json(await listDueAnnouncements(ctx));
  } catch (error) {
    return errorResponse(error);
  }
}
