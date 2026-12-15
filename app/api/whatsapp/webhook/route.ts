import { NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { parseInboundMessages } from "@/lib/whatsapp";
import { safeEqual, verifyMetaSignature } from "@/lib/secrets";
import { getAllowedSender } from "@/lib/assistant/senders";
import { handleInbound } from "@/lib/assistant/inbound";
import { runAfterResponse } from "@/lib/background";
import { logError, logEvent, maskWaId } from "@/lib/log";

// Processing (LLM call + WhatsApp replies) continues after the 200 via runAfterResponse,
// which is bounded by this.
export const maxDuration = 60;
export const dynamic = "force-dynamic";

/** Meta's one-off verification handshake when the webhook URL is registered. */
export function GET(request: Request) {
  const url = new URL(request.url);
  const mode = url.searchParams.get("hub.mode");
  const token = url.searchParams.get("hub.verify_token");
  const challenge = url.searchParams.get("hub.challenge");
  const expected = process.env.WA_VERIFY_TOKEN;

  if (mode === "subscribe" && expected && token && safeEqual(token, expected) && challenge) {
    return new Response(challenge, { status: 200, headers: { "Content-Type": "text/plain" } });
  }
  return new Response("forbidden", { status: 403 });
}

/**
 * Acknowledge fast, process after: verify the signature, drop non-allowlisted senders,
 * dedupe on the WhatsApp message id (Meta retries on any non-200 or slow response), then
 * return 200 and hand the real work to runAfterResponse.
 */
export async function POST(request: Request) {
  const rawBody = await request.text();
  const appSecret = process.env.WA_APP_SECRET;
  if (!appSecret) {
    logError("wa.webhook.misconfigured", new Error("WA_APP_SECRET is not set"));
    return new Response("not configured", { status: 500 });
  }
  if (!verifyMetaSignature(rawBody, request.headers.get("x-hub-signature-256"), appSecret)) {
    logEvent("wa.webhook.bad_signature");
    return new Response("invalid signature", { status: 401 });
  }

  let payload: unknown;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return NextResponse.json({ ok: true });
  }

  for (const message of parseInboundMessages(payload)) {
    try {
      const sender = await getAllowedSender(message.from);
      if (!sender) {
        logEvent("wa.in.ignored_not_allowlisted", { from: maskWaId(message.from), type: message.type });
        continue;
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
          logEvent("wa.in.duplicate", { from: maskWaId(message.from) });
          continue;
        }
        throw error;
      }

      runAfterResponse("wa.process", () => handleInbound(sender, message));
    } catch (error) {
      // Still 200: a retry from Meta wouldn't fix a DB error on our side and would only
      // produce duplicate work once it recovers.
      logError("wa.webhook.message_failed", error, { from: maskWaId(message.from) });
    }
  }

  return NextResponse.json({ ok: true });
}
