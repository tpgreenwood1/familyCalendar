import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { isTelegramId, parseTelegramUpdate, verifyTelegramSecret } from "@/lib/telegram";

const privateChat = { id: 123456789, type: "private" };
const user = { id: 123456789, is_bot: false, first_name: "Tom" };

describe("parseTelegramUpdate", () => {
  it("parses a private text message", () => {
    const m = parseTelegramUpdate({
      update_id: 1001,
      message: { message_id: 5, date: 1_766_000_000, from: user, chat: privateChat, text: "out of milk" },
    });
    expect(m).toMatchObject({
      id: "tg:1001",
      from: "tg:123456789",
      text: "out of milk",
      buttonId: null,
      type: "text",
      timestamp: 1_766_000_000_000,
      callbackQueryId: null,
    });
  });

  it("parses a button tap into the same confirm:<id> button id WhatsApp uses", () => {
    const m = parseTelegramUpdate({
      update_id: 1002,
      callback_query: {
        id: "cbq-1",
        from: user,
        data: "confirm:3f2a1c9e-1111-2222-3333-444455556666",
        message: { message_id: 9, date: 1, chat: privateChat, text: "Add Dentist?" },
      },
    });
    expect(m).toMatchObject({
      id: "tg:1002",
      from: "tg:123456789",
      text: null,
      buttonId: "confirm:3f2a1c9e-1111-2222-3333-444455556666",
      type: "button",
      callbackQueryId: "cbq-1",
      buttonMessageId: 9,
    });
  });

  it("keeps non-text messages (so the assistant can say it only reads text)", () => {
    const m = parseTelegramUpdate({
      update_id: 1003,
      message: { message_id: 6, date: 1, from: user, chat: privateChat },
    });
    expect(m).toMatchObject({ text: null, type: "other" });
  });

  it("ignores group chats, bots, edits and junk", () => {
    expect(
      parseTelegramUpdate({
        update_id: 1,
        message: { message_id: 1, date: 1, from: user, chat: { id: -100, type: "group" }, text: "hi" },
      })
    ).toBeNull();
    expect(
      parseTelegramUpdate({
        update_id: 2,
        message: { message_id: 1, date: 1, from: { ...user, is_bot: true }, chat: privateChat, text: "hi" },
      })
    ).toBeNull();
    expect(parseTelegramUpdate({ update_id: 3, edited_message: {} })).toBeNull();
    expect(parseTelegramUpdate(null)).toBeNull();
    expect(parseTelegramUpdate({ foo: 1 })).toBeNull();
  });
});

describe("verifyTelegramSecret", () => {
  it("accepts only the exact secret", () => {
    expect(verifyTelegramSecret("s3cret_value", "s3cret_value")).toBe(true);
    expect(verifyTelegramSecret("wrong", "s3cret_value")).toBe(false);
    expect(verifyTelegramSecret(null, "s3cret_value")).toBe(false);
    expect(verifyTelegramSecret("", "s3cret_value")).toBe(false);
  });
});

describe("isTelegramId", () => {
  it("routes tg: ids to Telegram and bare numbers to WhatsApp", () => {
    expect(isTelegramId("tg:123456789")).toBe(true);
    expect(isTelegramId("447700900123")).toBe(false);
  });
});
