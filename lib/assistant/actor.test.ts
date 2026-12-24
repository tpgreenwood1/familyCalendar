import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({
  prisma: {
    familyMember: {
      findFirst: async ({ where }: { where: { linkedUserId: string } }) =>
        where.linkedUserId === "u1" ? { name: "Dad" } : null,
    },
  },
}));

import { actorFromSender, actorFromSession, maxChangesPerMessage } from "@/lib/assistant/actor";

const sender = (waId: string) => ({
  waId,
  name: "Tom",
  role: "parent",
  familyGroupId: 1,
  userId: "u1",
  createdAt: new Date(),
});

describe("AssistantActor", () => {
  it("derives the channel from the sender id", () => {
    expect(actorFromSender(sender("tg:123"))).toEqual({
      key: "tg:123",
      channel: "telegram",
      name: "Tom",
      familyGroupId: 1,
      userId: "u1",
    });
    expect(actorFromSender(sender("447700900001")).channel).toBe("whatsapp");
  });

  it("builds a web actor named after the user's roster card, else their account name", async () => {
    const ctx = (id: string) => ({ user: { id, email: "a@example.com", name: "Tom G" }, familyGroupId: 1 });
    expect(await actorFromSession(ctx("u1"))).toEqual({
      key: "web:u1",
      channel: "web",
      name: "Dad",
      familyGroupId: 1,
      userId: "u1",
    });
    expect((await actorFromSession(ctx("u2"))).name).toBe("Tom G");
  });

  it("caps changes per message by channel (docs/ASSISTANT_WEB.md §7.2)", () => {
    expect(maxChangesPerMessage({ channel: "telegram" })).toBe(5);
    expect(maxChangesPerMessage({ channel: "whatsapp" })).toBe(5);
    expect(maxChangesPerMessage({ channel: "web" })).toBe(15);
  });
});
