import { beforeEach, describe, expect, it, vi } from "vitest";
import { DateTime } from "luxon";
import { Prisma } from "@prisma/client";
import { runTick, isDigestDue, isEveningDue, isLeadDue, formatSpokenTime, remindersEnabled } from "@/lib/reminders";

// In-memory stand-ins for the tables the tick touches.
const reminderLog = new Set<string>();
const announcements: { text: string }[] = [];
const sendReminder = vi.fn<(...args: unknown[]) => Promise<void>>(async () => {});

const swimming = {
  eventId: 7,
  title: "Swimming",
  notes: null,
  location: null,
  allDay: false,
  startAt: new Date("2026-12-16T16:00:00Z"), // Wed 16 Dec, 16:00 GMT
  endAt: new Date("2026-12-16T17:00:00Z"),
  recurrence: "none",
  recurrenceEndDate: null,
  participants: [{ id: 1, name: "Sam" }],
};

vi.mock("@/lib/prisma", () => ({
  prisma: {
    familyGroup: { findMany: async () => [{ id: 1, timezone: "Europe/London" }] },
    // Family-scoped packing rules replaced the global kit_rules (docs/ASSISTANT_WEB.md D9).
    packingRule: {
      findMany: async ({ where }: { where: { familyGroupId: number } }) =>
        where.familyGroupId === 1
          ? [
              {
                id: 1,
                name: "Swimming",
                trigger: "EVENT",
                matchKeywords: ["swimming"],
                daysOfWeek: [],
                activeDuringHoliday: false,
                reminderLeadMinutes: null,
                active: true,
                items: ["swimming kit", "towel", "goggles"].map((text, order) => ({ text, kind: "BRING", order })),
                members: [],
              },
            ]
          : [],
    },
    allowedSender: {
      findMany: async () => [
        { waId: "447700900001", name: "Alex", familyGroupId: 1 },
        { waId: "447700900002", name: "Jo", familyGroupId: 1 },
      ],
    },
    reminderLog: {
      create: async ({ data }: { data: { eventId: string; kind: string; channel: string } }) => {
        const key = `${data.eventId}|${data.kind}|${data.channel}`;
        if (reminderLog.has(key)) {
          throw new Prisma.PrismaClientKnownRequestError("duplicate", { code: "P2002", clientVersion: "5" });
        }
        reminderLog.add(key);
      },
      deleteMany: async () => {},
    },
    appConfig: { upsert: async () => {} },
    announcement: { create: async ({ data }: { data: { text: string } }) => announcements.push(data) },
  },
}));

vi.mock("@/lib/calendar", () => ({
  listFamilyEventsInRange: async (_family: number, start: Date, end: Date) =>
    [swimming].filter((e) => e.startAt < end && e.endAt > start),
}));

vi.mock("@/lib/messaging", () => ({ sendReminder: (...args: unknown[]) => sendReminder(...args) }));


beforeEach(() => {
  reminderLog.clear();
  announcements.length = 0;
  sendReminder.mockClear();
});

describe("evening preview (acceptance: build step 2)", () => {
  it("includes the kit line exactly once even if the tick runs twice", async () => {
    const now = new Date("2026-12-15T19:35:00Z"); // 19:35 in London (GMT)
    await runTick({ now });
    const second = await runTick({ now: new Date("2026-12-15T19:40:00Z") });

    expect(second.sent).toBe(0);
    expect(sendReminder).toHaveBeenCalledTimes(2); // once per parent
    for (const [, text, template] of sendReminder.mock.calls as [string, string, { name: string }][]) {
      expect(text.match(/swimming kit, towel, goggles/g)).toHaveLength(1);
      expect(text).toContain("16:00 Swimming (Sam)");
      expect(template.name).toBe("daily_digest");
    }
    expect(announcements).toHaveLength(1);
    expect(announcements[0].text).toBe("Tomorrow: Swimming for Sam at 4pm. Pack swimming kit, towel, goggles.");
  });

  it("sends nothing outside the reminder windows", async () => {
    await runTick({ now: new Date("2026-12-15T13:00:00Z") });
    expect(sendReminder).not.toHaveBeenCalled();
  });

  it("sends the 60-minute lead reminder once", async () => {
    await runTick({ now: new Date("2026-12-16T15:05:00Z") });
    await runTick({ now: new Date("2026-12-16T15:10:00Z") });
    expect(sendReminder).toHaveBeenCalledTimes(2);
    const [, text, template] = sendReminder.mock.calls[0] as [string, string, { name: string; params: string[] }];
    expect(text).toContain("Swimming (Sam) at 16:00");
    expect(template).toEqual({ name: "event_reminder", params: ["Swimming", "16:00", "swimming kit, towel, goggles"] });
  });
});

describe("reminder windows across BST/GMT", () => {
  it("uses local time, not UTC", () => {
    // 06:30 UTC in July is 07:30 BST -> digest due; in December it's 06:30 GMT -> not due.
    expect(isDigestDue(DateTime.fromISO("2026-07-01T06:30:00Z").setZone("Europe/London"))).toBe(true);
    expect(isDigestDue(DateTime.fromISO("2026-12-01T06:30:00Z").setZone("Europe/London"))).toBe(false);
    expect(isEveningDue(DateTime.fromISO("2026-07-01T18:35:00Z").setZone("Europe/London"))).toBe(true);
    expect(isEveningDue(DateTime.fromISO("2026-07-01T19:29:00+01:00").setZone("Europe/London"))).toBe(false);
  });

  it("lead window runs from start-lead until start", () => {
    const start = new Date("2026-12-16T16:00:00Z");
    expect(isLeadDue(start, new Date("2026-12-16T14:59:00Z"), 60)).toBe(false);
    expect(isLeadDue(start, new Date("2026-12-16T15:00:00Z"), 60)).toBe(true);
    expect(isLeadDue(start, new Date("2026-12-16T16:00:00Z"), 60)).toBe(false);
    expect(isLeadDue(start, new Date("2026-12-16T15:30:00Z"), 0)).toBe(false);
  });

  it("speaks times naturally", () => {
    expect(formatSpokenTime(new Date("2026-07-01T15:30:00Z"), "Europe/London")).toBe("4:30pm");
  });
});

describe("remindersEnabled", () => {
  it("is off unless REMINDERS_ENABLED is exactly \"true\"", () => {
    for (const value of [undefined, "", "false", "1", "TRUE", "yes"]) {
      vi.stubEnv("REMINDERS_ENABLED", value as string);
      expect(remindersEnabled()).toBe(false);
    }
    vi.stubEnv("REMINDERS_ENABLED", "true");
    expect(remindersEnabled()).toBe(true);
    vi.unstubAllEnvs();
  });
});
