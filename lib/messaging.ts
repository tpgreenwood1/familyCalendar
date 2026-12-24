import * as whatsapp from "@/lib/whatsapp";
import * as telegram from "@/lib/telegram";

/**
 * Channel switch for the assistant and reminders (docs/ASSISTANT.md). A sender id starting
 * with "tg:" is Telegram; anything else is a WhatsApp number. Callers (lib/assistant/
 * inbound.ts, lib/reminders.ts) only ever talk to this module, so adding a channel never
 * touches them.
 */

export type { InboundMessage } from "@/lib/whatsapp";

export function sendText(to: string, body: string): Promise<string | null> {
  return telegram.isTelegramId(to) ? telegram.sendText(to, body) : whatsapp.sendText(to, body);
}

export function sendButtons(
  to: string,
  body: string,
  buttons: { id: string; title: string }[]
): Promise<string | null> {
  return telegram.isTelegramId(to) ? telegram.sendButtons(to, body, buttons) : whatsapp.sendButtons(to, body, buttons);
}

/** `template` is only used for WhatsApp outside its 24h window; Telegram ignores it. */
export function sendReminder(
  to: string,
  freeText: string,
  template: { name: string; params: string[] }
): Promise<void> {
  return telegram.isTelegramId(to) ? telegram.sendReminder(to, freeText) : whatsapp.sendReminder(to, freeText, template);
}
