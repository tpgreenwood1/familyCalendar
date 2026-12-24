import { describe, expect, it, vi } from "vitest";

const { wa, tg } = vi.hoisted(() => {
  const channel = (name: string) => ({
    sendText: vi.fn(async () => name),
    sendButtons: vi.fn(async () => name),
    sendReminder: vi.fn(async () => {}),
  });
  return { wa: channel("wa"), tg: channel("tg") };
});
vi.mock("@/lib/whatsapp", () => wa);
vi.mock("@/lib/telegram", () => ({ ...tg, isTelegramId: (id: string) => id.startsWith("tg:") }));

import { sendButtons, sendReminder, sendText } from "@/lib/messaging";

describe("messaging channel switch", () => {
  it("sends tg: ids via Telegram and numbers via WhatsApp", async () => {
    expect(await sendText("tg:42", "hi")).toBe("tg");
    expect(await sendText("447700900123", "hi")).toBe("wa");
    await sendButtons("tg:42", "ok?", [{ id: "confirm:x", title: "Yes" }]);
    expect(tg.sendButtons).toHaveBeenCalledWith("tg:42", "ok?", [{ id: "confirm:x", title: "Yes" }]);
    await sendReminder("tg:42", "⏰ Swimming", { name: "event_reminder", params: [] });
    expect(tg.sendReminder).toHaveBeenCalledWith("tg:42", "⏰ Swimming");
    expect(wa.sendReminder).not.toHaveBeenCalled();
  });
});
