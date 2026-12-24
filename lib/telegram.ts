import { prisma } from "@/lib/prisma";
import { safeEqual } from "@/lib/secrets";
import { logError, logEvent, maskWaId } from "@/lib/log";
import type { InboundMessage } from "@/lib/whatsapp";

/**
 * Telegram Bot API client (docs/ASSISTANT.md "Telegram"). Same shape as lib/whatsapp.ts so
 * the assistant can use either channel through lib/messaging.ts. Telegram senders are
 * stored as "tg:<user id>" in the existing allowed_senders.wa_id / wa_messages.wa_id
 * columns (no migration); in a private chat the chat id equals the user id, so that id is
 * also where replies go. Unlike WhatsApp there's no 24h window and no templates: once a
 * user has pressed Start, the bot can message them at any time.
 */

export const TELEGRAM_PREFIX = "tg:";

export function isTelegramId(id: string): boolean {
  return id.startsWith(TELEGRAM_PREFIX);
}

export function toTelegramId(userId: number | string): string {
  return `${TELEGRAM_PREFIX}${userId}`;
}

function chatIdOf(id: string): string {
  return id.slice(TELEGRAM_PREFIX.length);
}

type TelegramUser = { id: number; is_bot?: boolean; first_name?: string };
type TelegramChat = { id: number; type: string };
type TelegramMessage = {
  message_id: number;
  date: number;
  from?: TelegramUser;
  chat: TelegramChat;
  text?: string;
};
type TelegramCallbackQuery = {
  id: string;
  from: TelegramUser;
  data?: string;
  message?: TelegramMessage;
};
export type TelegramUpdate = {
  update_id: number;
  message?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
};

export type TelegramInbound = InboundMessage & {
  /** Set for button taps: must be answered (answerCallbackQuery) to stop the spinner. */
  callbackQueryId: string | null;
  /** The bot message the tapped button was on, so its buttons can be removed. */
  buttonMessageId: number | null;
};

/**
 * One update -> one inbound message, or null for anything the assistant ignores: group
 * chats (private chats only for now), bots, edits, and other update types. The update_id
 * is unique per bot, so it doubles as the dedupe key against Telegram's retries.
 */
export function parseTelegramUpdate(update: unknown): TelegramInbound | null {
  const u = update as TelegramUpdate | null;
  if (!u || typeof u.update_id !== "number") return null;

  if (u.message) {
    const m = u.message;
    if (m.chat?.type !== "private" || !m.from || m.from.is_bot) return null;
    return {
      id: `tg:${u.update_id}`,
      from: toTelegramId(m.from.id),
      timestamp: m.date * 1000,
      text: typeof m.text === "string" ? m.text : null,
      buttonId: null,
      type: typeof m.text === "string" ? "text" : "other",
      raw: u,
      callbackQueryId: null,
      buttonMessageId: null,
    };
  }

  if (u.callback_query) {
    const q = u.callback_query;
    if (q.from.is_bot || (q.message && q.message.chat.type !== "private")) return null;
    return {
      id: `tg:${u.update_id}`,
      from: toTelegramId(q.from.id),
      timestamp: Date.now(),
      text: null,
      buttonId: q.data ?? null,
      type: "button",
      raw: u,
      callbackQueryId: q.id,
      buttonMessageId: q.message?.message_id ?? null,
    };
  }

  return null;
}

/** Telegram sends the secret_token given to setWebhook in this header on every call. */
export function verifyTelegramSecret(header: string | null, secret: string): boolean {
  return !!header && safeEqual(header, secret);
}

function isConfigured(): boolean {
  return !!process.env.TELEGRAM_BOT_TOKEN;
}

/** Calls a Bot API method. Errors carry Telegram's description, never the token. */
export async function telegramApi<T = unknown>(method: string, body: Record<string, unknown>): Promise<T> {
  const res = await fetch(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = (await res.json().catch(() => ({}))) as { ok?: boolean; result?: T; description?: string };
  if (!res.ok || !json.ok) {
    throw new Error(`Telegram ${method} failed (${res.status}): ${json.description ?? ""}`);
  }
  return json.result as T;
}

async function send(to: string, payload: Record<string, unknown>, logBody: string): Promise<string | null> {
  if (!isConfigured()) {
    logEvent("tg.send.skipped_unconfigured", { to: maskWaId(to) });
    return null;
  }
  const chatId = chatIdOf(to);
  const result = await telegramApi<{ message_id: number }>("sendMessage", { chat_id: chatId, ...payload });
  const id = `tg-out:${chatId}:${result.message_id}`;
  // Logged like WhatsApp's outbound messages, so recentHistory() sees the bot's side too.
  await prisma.waMessage
    .create({ data: { id, waId: to, direction: "out", body: logBody, raw: payload as object } })
    .catch((error) => logError("tg.out.log_failed", error));
  logEvent("tg.send.ok", { to: maskWaId(to) });
  return id;
}

export function sendText(to: string, body: string): Promise<string | null> {
  return send(to, { text: body.slice(0, 4096), link_preview_options: { is_disabled: true } }, body);
}

/** Inline buttons on one row. callback_data is limited to 64 bytes ("confirm:<uuid>" is 44). */
export function sendButtons(to: string, body: string, buttons: { id: string; title: string }[]): Promise<string | null> {
  return send(
    to,
    {
      text: body.slice(0, 4096),
      reply_markup: { inline_keyboard: [buttons.map((b) => ({ text: b.title, callback_data: b.id }))] },
    },
    body
  );
}

/** Telegram has no service window or templates, so a reminder is just a message. */
export async function sendReminder(to: string, freeText: string): Promise<void> {
  await sendText(to, freeText);
}

/** Stops the button's loading spinner and removes the buttons, so they can't be tapped twice. */
export async function acknowledgeButton(message: TelegramInbound): Promise<void> {
  if (message.callbackQueryId) {
    await telegramApi("answerCallbackQuery", { callback_query_id: message.callbackQueryId });
  }
  if (message.buttonMessageId) {
    await telegramApi("editMessageReplyMarkup", {
      chat_id: chatIdOf(message.from),
      message_id: message.buttonMessageId,
      reply_markup: { inline_keyboard: [] },
    }).catch(() => {}); // already edited, or too old to edit: harmless
  }
}
