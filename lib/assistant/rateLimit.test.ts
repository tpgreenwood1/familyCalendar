import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const count = vi.fn(async () => 0);
vi.mock("@/lib/prisma", () => ({ prisma: { waMessage: { count: (...a: unknown[]) => (count as (...x: unknown[]) => Promise<number>)(...a) } } }));

import { checkRateLimit, checkWebRateLimit, RATE_WINDOW_MS, resetWebRateLimit } from "@/lib/assistant/rateLimit";

describe("web rate limit (in-memory, docs/ASSISTANT_WEB.md §8.1)", () => {
  beforeEach(() => {
    resetWebRateLimit();
    process.env.ASSISTANT_RATE_LIMIT = "3";
  });
  afterEach(() => {
    delete process.env.ASSISTANT_RATE_LIMIT;
  });

  it("allows ASSISTANT_RATE_LIMIT requests per window, then limits", () => {
    const t = 1_000_000;
    expect(checkWebRateLimit("web:u1", t)).toBe("ok");
    expect(checkWebRateLimit("web:u1", t + 1)).toBe("ok");
    expect(checkWebRateLimit("web:u1", t + 2)).toBe("ok");
    expect(checkWebRateLimit("web:u1", t + 3)).not.toBe("ok");
  });

  it("is per actor", () => {
    const t = 1_000_000;
    for (let i = 0; i < 3; i++) checkWebRateLimit("web:u1", t + i);
    expect(checkWebRateLimit("web:u2", t + 5)).toBe("ok");
  });

  it("slides: requests older than the window stop counting", () => {
    const t = 1_000_000;
    for (let i = 0; i < 3; i++) checkWebRateLimit("web:u1", t + i);
    expect(checkWebRateLimit("web:u1", t + RATE_WINDOW_MS + 3)).toBe("ok");
  });

  it("routes web keys to the in-memory counter and others to wa_messages", async () => {
    count.mockClear();
    expect(await checkRateLimit("web:u9")).toBe("ok");
    expect(count).not.toHaveBeenCalled();
    await checkRateLimit("tg:123");
    expect(count).toHaveBeenCalledTimes(1);
  });
});
