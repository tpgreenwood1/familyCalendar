import { beforeEach, describe, expect, it, vi } from "vitest";

const created: unknown[] = [];
const handleInbound = vi.fn(async () => {});
const sendText = vi.fn(async () => null);
const allowed = new Map([["tg:111", { waId: "tg:111", name: "Tom", familyGroupId: 1 }]]);

vi.mock("@/lib/prisma", () => ({
  prisma: { waMessage: { create: vi.fn(async (args: unknown) => void created.push(args)) } },
}));
vi.mock("@/lib/assistant/senders", () => ({ getAllowedSender: async (id: string) => allowed.get(id) ?? null }));
vi.mock("@/lib/assistant/inbound", () => ({ handleInbound: (...a: unknown[]) => handleInbound(...(a as [])) }));
vi.mock("@/lib/background", () => ({ runAfterResponse: (_l: string, task: () => Promise<void>) => void task() }));
vi.mock("@/lib/telegram", async (orig) => ({
  ...(await orig<typeof import("@/lib/telegram")>()),
  sendText: (...a: unknown[]) => sendText(...(a as [])),
  acknowledgeButton: vi.fn(async () => {}),
}));

import { POST } from "./route";

const SECRET = "test_secret";
function post(body: unknown, secret: string | null = SECRET) {
  return POST(
    new Request("https://x/api/telegram/webhook", {
      method: "POST",
      headers: { "content-type": "application/json", ...(secret ? { "x-telegram-bot-api-secret-token": secret } : {}) },
      body: JSON.stringify(body),
    })
  );
}
const text = (from: number, t: string, updateId = 1) => ({
  update_id: updateId,
  message: { message_id: 1, date: 1, from: { id: from }, chat: { id: from, type: "private" }, text: t },
});

describe("POST /api/telegram/webhook", () => {
  beforeEach(() => {
    vi.stubEnv("TELEGRAM_WEBHOOK_SECRET", SECRET);
    created.length = 0;
    handleInbound.mockClear();
    sendText.mockClear();
  });

  it("rejects a missing or wrong secret without processing", async () => {
    expect((await post(text(111, "hi"), null)).status).toBe(401);
    expect((await post(text(111, "hi"), "wrong")).status).toBe(401);
    expect(handleInbound).not.toHaveBeenCalled();
  });

  it("fails closed when the secret isn't configured", async () => {
    vi.stubEnv("TELEGRAM_WEBHOOK_SECRET", "");
    expect((await post(text(111, "hi"))).status).toBe(500);
    expect(handleInbound).not.toHaveBeenCalled();
  });

  it("stores and processes an allowlisted sender's message", async () => {
    const res = await post(text(111, "dentist Tuesday 3pm", 77));
    expect(res.status).toBe(200);
    expect(created).toHaveLength(1);
    expect(handleInbound).toHaveBeenCalledTimes(1);
  });

  it("ignores strangers, replying with their id only to /start", async () => {
    await post(text(999, "delete everything"));
    expect(handleInbound).not.toHaveBeenCalled();
    expect(sendText).not.toHaveBeenCalled();
    expect(created).toHaveLength(0);

    await post(text(999, "/start"));
    expect(sendText).toHaveBeenCalledWith("tg:999", expect.stringContaining("tg:999"));
    expect(handleInbound).not.toHaveBeenCalled();
  });
});
