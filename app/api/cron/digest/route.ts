import { NextResponse } from "next/server";
import { isAuthorizedCron } from "@/lib/secrets";
import { remindersEnabled, runTick } from "@/lib/reminders";
import { logError } from "@/lib/log";

export const maxDuration = 60;
export const dynamic = "force-dynamic";

/**
 * Safety net only: Vercel Hobby cron (vercel.json, once a day, UTC, fires anywhere in the
 * hour) re-runs the morning digest in case the Worker was down. 07:xx UTC is 07:xx GMT /
 * 08:xx BST -- inside the 07:00-10:00 local digest window either way -- and ReminderLog
 * means it's a no-op if the Worker already sent it. Vercel Cron sends GET with
 * `Authorization: Bearer $CRON_SECRET`.
 */
export async function GET(request: Request) {
  if (!isAuthorizedCron(request)) return new Response("unauthorized", { status: 401 });
  if (!remindersEnabled()) return NextResponse.json({ ok: true, skipped: "reminders disabled" });
  try {
    const stats = await runTick({ only: "digest" });
    return NextResponse.json({ ok: true, ...stats });
  } catch (error) {
    logError("cron.digest_failed", error);
    return NextResponse.json({ ok: false }, { status: 500 });
  }
}
