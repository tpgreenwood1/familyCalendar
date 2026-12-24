import { NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { acknowledgeButton, parseTelegramUpdate, sendText, verifyTelegramSecret } from "@/lib/telegram";
import { getAllowedSender } from "@/lib/assistant/senders";
import { handleInbound } from "@/lib/assistant/inbound";
import { runAfterResponse } from "@/lib/background";
import { logError, logEvent, maskWaId } from "@/lib/log";

// Processing (LLM call + replies) continues after the 200 via runAfterResponse.
export const maxDuration = 60;
export const dynamic = "force-dynamic";

/**
 * Telegram webhook (docs/ASSISTANT.md "Telegram"), registered by
 * scripts/telegram-set-webhook.ts. Same flow as the WhatsApp webhook: check the secret,
 * drop non-allowlisted senders, dedupe on the update id, return 200, then process in the
 * background. Telegram retries on any non-2xx, so everything after the secret check is 200.
 */
export async function POST(request: Request) {
  const secret = process.env.TELEGRAM_WEBHOOK_SECRET;
  if (!secret) {
    logError("tg.webhook.misconfigured", new Error("TELEGRAM_WEBHOOK_SECRET is not set"));
    return new Response("not configured", { status: 500 });
  }
  if (!verifyTelegramSecret(request.headers.get("x-telegram-bot-api-secret-token"), secret)) {
    logEvent("tg.webhook.bad_secret");
    return new Response("unauthorized", { status: 401 });
  }

  let update: unknown;
  try {
    update = await request.json();
  } catch {
    return NextResponse.json({ ok: true });
  }

  const message = parseTelegramUpdate(update);
  if (!message) return NextResponse.json({ ok: true });

  try {
    if (message.callbackQueryId) {
      runAfterResponse("tg.ack_button", () => acknowledgeButton(message));
    }

    const sender = await getAllowedSender(message.from);
    if (!sender) {
      logEvent("tg.in.ignored_not_allowlisted", { from: maskWaId(message.from), type: message.type });
      // Only Start/"/id" get a reply, so a stranger can't make the bot chatty -- it tells the
      // user the id a parent needs to add them (scripts/add-allowed-sender.ts).
      if (message.text && /^\/(start|id)\b/i.test(message.text.trim())) {
        runAfterResponse("tg.reply_unknown", async () => {
          await sendText(
            message.from,
            `Hi! This bot only answers family members. Your id is ${message.from} — ask a parent to add it.`
          );
        });
      }
      return NextResponse.json({ ok: true });
    }

    try {
      await prisma.waMessage.create({
        data: {
          id: message.id,
          waId: message.from,
          direction: "in",
          body: message.text,
          raw: message.raw as Prisma.InputJsonValue,
        },
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
        logEvent("tg.in.duplicate", { from: maskWaId(message.from) });
        return NextResponse.json({ ok: true });
      }
      throw error;
    }

    runAfterResponse("tg.process", () => handleInbound(sender, message));
  } catch (error) {
    // Still 200: a retry from Telegram wouldn't fix a DB error on our side.
    logError("tg.webhook.message_failed", error, { from: maskWaId(message.from) });
  }

  return NextResponse.json({ ok: true });
}
