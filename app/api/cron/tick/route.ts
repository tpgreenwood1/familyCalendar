import { NextResponse } from "next/server";
import { isAuthorizedCron } from "@/lib/secrets";
import { remindersEnabled, runTick } from "@/lib/reminders";
import { logError } from "@/lib/log";

export const maxDuration = 60;
export const dynamic = "force-dynamic";

/** Called every 5 minutes by the Cloudflare Worker scheduler (worker/). Idempotent. */
export async function POST(request: Request) {
  if (!isAuthorizedCron(request)) return new Response("unauthorized", { status: 401 });
  if (!remindersEnabled()) return NextResponse.json({ ok: true, skipped: "reminders disabled" });
  try {
    const stats = await runTick();
    return NextResponse.json({ ok: true, ...stats });
  } catch (error) {
    logError("cron.tick_failed", error);
    return NextResponse.json({ ok: false }, { status: 500 });
  }
}
