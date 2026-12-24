import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { isAuthorizedCron } from "@/lib/secrets";
import { LAST_TICK_KEY, remindersEnabled } from "@/lib/reminders";
import { DEFAULT_LLM_MODEL } from "@/lib/assistant/llm";

export const dynamic = "force-dynamic";

/** A scheduler tick should land every 5 minutes; flag it once it's clearly overdue. */
const TICK_STALE_MS = 20 * 60 * 1000;

/**
 * Health check (docs/ASSISTANT.md "Hardening"). Public callers get only ok/db. With the
 * cron secret (x-cron-secret or Bearer), it also reports which assistant settings are
 * present (never their values) and whether the scheduler is ticking.
 */
export async function GET(request: Request) {
  let db = false;
  let lastTickAt: string | null = null;
  try {
    await prisma.$queryRaw`SELECT 1`;
    db = true;
    lastTickAt = (await prisma.appConfig.findUnique({ where: { key: LAST_TICK_KEY } }))?.value ?? null;
  } catch {
    db = false;
  }

  const body: Record<string, unknown> = { ok: db, db, time: new Date().toISOString() };

  if (isAuthorizedCron(request)) {
    const present = (name: string) => !!process.env[name];
    body.config = {
      whatsapp: ["WA_PHONE_NUMBER_ID", "WA_TOKEN", "WA_VERIFY_TOKEN", "WA_APP_SECRET"].every(present),
      telegram: ["TELEGRAM_BOT_TOKEN", "TELEGRAM_WEBHOOK_SECRET"].every(present),
      openai: present("OPENAI_API_KEY"),
      llmModel: process.env.LLM_MODEL || `${DEFAULT_LLM_MODEL} (default)`,
      confirmMode: process.env.CONFIRM_MODE || "always (default)",
      remindersEnabled: remindersEnabled(),
    };
    body.scheduler = {
      lastTickAt,
      // No scheduler is expected while reminders are switched off, so it can't be stale.
      stale:
        remindersEnabled() && (!lastTickAt || Date.now() - new Date(lastTickAt).getTime() > TICK_STALE_MS),
    };
  }

  return NextResponse.json(body, { status: db ? 200 : 503 });
}
