import type { AllowedSender } from "@prisma/client";
import { sendText, type InboundMessage } from "@/lib/whatsapp";
import { logEvent, maskWaId } from "@/lib/log";

/** Processes one deduped, allowlisted inbound message (runs after the webhook's 200). */
export async function handleInbound(sender: AllowedSender, message: InboundMessage): Promise<void> {
  logEvent("wa.in.process", { from: maskWaId(sender.waId), type: message.type });
  // Stage 1 (docs/ASSISTANT.md build order): echo, to prove the round trip.
  await sendText(sender.waId, `Hi ${sender.name}, you said: ${message.text ?? `(${message.type})`}`);
}
