import { describe, expect, it, vi } from "vitest";
import { resolveToolCall } from "@/lib/assistant/resolve";
import { needsConfirmation, confirmationText } from "@/lib/assistant/confirm";
import { classifyText } from "@/lib/assistant/inbound";
import { parseToolCall, llmTools } from "@/lib/assistant/tools";
import { UserFacingError, type Op } from "@/lib/assistant/ops";

vi.mock("@/lib/whatsapp", () => ({ sendText: vi.fn(), sendButtons: vi.fn() }));

const sam = { id: 3, name: "Sam", familyGroupId: 1, active: true };
const events = [
  {
    // Weekly swimming, Thursdays 16:00 London, started in November (GMT).
    id: 7,
    title: "Swimming",
    startAt: new Date("2026-11-05T16:00:00Z"),
    endAt: new Date("2026-11-05T17:00:00Z"),
    allDay: false,
    rrule: "FREQ=WEEKLY;BYDAY=TH",
    excludedStarts: [],
    participants: [{ familyMember: sam }],
  },
  {
    // Weekly football, Saturdays 10:00.
    id: 9,
    title: "Football",
    startAt: new Date("2026-11-07T10:00:00Z"),
    endAt: new Date("2026-11-07T11:30:00Z"),
    allDay: false,
    rrule: "FREQ=WEEKLY;BYDAY=SA",
    excludedStarts: [],
    participants: [{ familyMember: sam }],
  },
  {
    id: 12,
    title: "Parents' evening",
    startAt: new Date("2026-12-18T18:00:00Z"),
    endAt: new Date("2026-12-18T19:00:00Z"),
    allDay: false,
    rrule: null,
    excludedStarts: [],
    participants: [],
  },
];
const shopping = [
  { id: 50, name: "Eggs", category: "GROCERIES", checked: false },
  { id: 51, name: "Bin bags", category: "OTHER", checked: false },
];

vi.mock("@/lib/prisma", () => ({
  prisma: {
    calendarEvent: {
      findFirst: async ({ where }: { where: { id: number } }) => events.find((e) => e.id === where.id) ?? null,
    },
    familyMember: {
      findMany: async () => [
        sam,
        { id: 4, name: "Alex Smith", familyGroupId: 1, active: true },
        // The sender's own roster card: linked to env.ctx.user, named differently from them.
        { id: 5, name: "Dad", familyGroupId: 1, active: true, linkedUserId: "u1" },
      ],
    },
    shoppingItem: { findMany: async () => shopping },
  },
}));

const env = {
  ctx: { user: { id: "u1", email: "a@example.com", name: "Alex" }, familyGroupId: 1 },
  timezone: "Europe/London",
  now: new Date("2026-12-15T09:00:00Z"), // Tue 15 Dec 2026
  senderName: "Tom",
};

async function resolve(name: string, input: unknown) {
  const call = parseToolCall(name, input);
  expect(call).not.toBeNull();
  return resolveToolCall(env, call!);
}

describe("resolveToolCall (acceptance cases, deterministic part)", () => {
  it("'swimming cancelled this week' cancels just Thursday's occurrence", async () => {
    const r = await resolve("cancel_event", { event_id: 7, scope: "this_occurrence", occurrence_date: "2026-12-17" });
    expect(r.proposals).toEqual([
      {
        op: { type: "cancel_event", eventId: 7, occurrenceStart: "2026-12-17T16:00:00.000Z" },
        summary: "Cancel Swimming (Sam) on Thu 17 Dec 16:00 (just this one)",
      },
    ]);
  });

  it("refuses a date the repeating event isn't on", async () => {
    await expect(
      resolve("cancel_event", { event_id: 7, scope: "this_occurrence", occurrence_date: "2026-12-16" })
    ).rejects.toThrow("Swimming isn't on Wed 16 Dec.");
  });

  it("asks which date when a single occurrence is meant but none is given", async () => {
    await expect(resolve("cancel_event", { event_id: 7, scope: "this_occurrence" })).rejects.toBeInstanceOf(
      UserFacingError
    );
  });

  it("cancels a whole series only when asked", async () => {
    const r = await resolve("cancel_event", { event_id: 7, scope: "series" });
    expect(r.proposals[0].op).toEqual({ type: "cancel_event", eventId: 7, occurrenceStart: null });
    expect(r.proposals[0].summary).toBe("Cancel every Swimming (Sam) (the whole weekly series)");
  });

  it("rejects an unknown event id", async () => {
    await expect(resolve("cancel_event", { event_id: 999, scope: "series" })).rejects.toThrow(
      "I couldn't find that event on the calendar."
    );
  });

  it("'move football to 5pm Saturday' moves just that occurrence", async () => {
    const r = await resolve("move_event", {
      event_id: 9,
      scope: "this_occurrence",
      occurrence_date: "2026-12-19",
      new_start_time: "17:00",
    });
    expect(r.proposals[0].op).toEqual({
      type: "move_event",
      eventId: 9,
      occurrenceStart: "2026-12-19T10:00:00.000Z",
      startAt: "2026-12-19T17:00:00.000Z",
      endAt: "2026-12-19T18:30:00.000Z",
    });
    expect(r.proposals[0].summary).toBe("Move Football (Sam) from Sat 19 Dec 10:00 to Sat 19 Dec 17:00 (just this one)");
  });

  it("moves a whole series by shifting its base", async () => {
    const r = await resolve("move_event", { event_id: 9, scope: "series", new_start_time: "09:00" });
    expect(r.proposals[0].op).toMatchObject({
      occurrenceStart: null,
      startAt: "2026-11-07T09:00:00.000Z",
      endAt: "2026-11-07T10:30:00.000Z",
    });
  });

  it("'dentist Tuesday 3pm for Sam' adds a one-off event in London time", async () => {
    const r = await resolve("add_event", {
      title: "Dentist",
      date: "2026-12-22",
      start_time: "15:00",
      participant_names: ["sam"],
    });
    expect(r.proposals[0]).toEqual({
      op: {
        type: "add_event",
        title: "Dentist",
        startAt: "2026-12-22T15:00:00.000Z",
        endAt: "2026-12-22T16:00:00.000Z",
        allDay: false,
        participantIds: [3],
        location: null,
      },
      summary: "Add Dentist (Sam) on Tue 22 Dec at 15:00",
    });
  });

  it("converts summer times from BST", async () => {
    const r = await resolve("add_event", { title: "Fete", date: "2027-07-03", start_time: "15:00" });
    expect(r.proposals[0].op).toMatchObject({ startAt: "2027-07-03T14:00:00.000Z" });
  });

  it("matches first names and rejects unknown people", async () => {
    const r = await resolve("add_event", { title: "Haircut", date: "2026-12-22", participant_names: ["Alex"] });
    expect(r.proposals[0].op).toMatchObject({ participantIds: [4], allDay: true });
    await expect(
      resolve("add_event", { title: "Haircut", date: "2026-12-22", participant_names: ["Zed"] })
    ).rejects.toThrow('I don\'t know who "Zed" is in the family.');
  });

  it("maps 'me' and the sender's own name to their roster card", async () => {
    for (const who of ["Tom", "me", "Dad"]) {
      const r = await resolve("add_event", { title: "Dentist", date: "2026-12-22", start_time: "09:00", participant_names: [who] });
      expect(r.proposals[0].op).toMatchObject({ participantIds: [5] });
      expect(r.proposals[0].summary).toBe("Add Dentist (Dad) on Tue 22 Dec at 09:00");
    }
  });

  it("adds a multi-day all-day event, ending at midnight after the last day", async () => {
    const r = await resolve("add_event", { title: "Christmas with the Sowdens", date: "2026-12-24", end_date: "2026-12-27" });
    expect(r.proposals[0]).toEqual({
      op: {
        type: "add_event",
        title: "Christmas with the Sowdens",
        startAt: "2026-12-24T00:00:00.000Z",
        endAt: "2026-12-28T00:00:00.000Z",
        allDay: true,
        participantIds: [],
        location: null,
      },
      summary: "Add Christmas with the Sowdens from Thu 24 Dec to Sun 27 Dec (all day)",
    });
  });

  it("rejects bad multi-day ranges", async () => {
    await expect(
      resolve("add_event", { title: "X", date: "2026-12-24", end_date: "2026-12-20" })
    ).rejects.toThrow("The end date is before the start date");
    await expect(
      resolve("add_event", { title: "X", date: "2026-12-24", start_time: "10:00", end_date: "2026-12-27" })
    ).rejects.toThrow("all-day");
    await expect(
      resolve("add_event", { title: "X", date: "2026-12-24", end_date: "2027-03-01" })
    ).rejects.toThrow("more than 31 days");
  });

  it("rejects adding an event in the past", async () => {
    await expect(resolve("add_event", { title: "X", date: "2026-12-01", start_time: "10:00" })).rejects.toThrow(
      "is in the past"
    );
  });

  it("'add milk and eggs' skips what's already on the list", async () => {
    const r = await resolve("add_shopping_items", { items: [{ name: "milk" }, { name: "EGGS" }] });
    expect(r.proposals).toEqual([
      {
        op: { type: "add_shopping_items", items: [{ name: "Milk", category: "GROCERIES" }] },
        summary: "Add Milk to the shopping list",
      },
    ]);
    expect(r.notes).toEqual(["Eggs is already on the list."]);
  });

  it("removes only items that exist", async () => {
    const r = await resolve("remove_shopping_items", { item_ids: [51, 404] });
    expect(r.proposals[0]).toEqual({
      op: { type: "remove_shopping_items", itemIds: [51] },
      summary: "Remove Bin bags from the shopping list",
    });
  });
});

describe("tool validation", () => {
  it("rejects unknown tools and malformed input", () => {
    expect(parseToolCall("delete_all_events", {})).toBeNull();
    expect(parseToolCall("cancel_event", { event_id: "all", scope: "series" })).toBeNull();
    expect(parseToolCall("add_event", { title: "X", date: "tomorrow" })).toBeNull();
  });

  it("exposes no bulk or delete-everything tool", () => {
    expect(llmTools.map((t) => t.function.name).sort()).toEqual([
      "add_event",
      "add_shopping_items",
      "answer_question",
      "ask_clarification",
      "cancel_event",
      "list_shopping",
      "move_event",
      "remove_shopping_items",
    ]);
  });
});

describe("confirmation", () => {
  const add: Op = { type: "add_shopping_items", items: [{ name: "Milk", category: "GROCERIES" }] };
  const cancel: Op = { type: "cancel_event", eventId: 7, occurrenceStart: null };

  it("gates by CONFIRM_MODE", () => {
    expect(needsConfirmation([add], "always")).toBe(true);
    expect(needsConfirmation([add], "destructive")).toBe(false);
    expect(needsConfirmation([add, cancel], "destructive")).toBe(true);
    expect(needsConfirmation([cancel], "never")).toBe(false);
  });

  it("phrases a single change as a question", () => {
    expect(confirmationText(["Cancel Swimming on Thu 17 Dec 16:00"])).toBe("Cancel Swimming on Thu 17 Dec 16:00?");
    expect(confirmationText(["A", "B"])).toBe("Shall I:\n• A\n• B");
  });

  it("recognises typed replies", () => {
    expect(classifyText("Yes")).toBe("yes");
    expect(classifyText("y")).toBe("yes");
    expect(classifyText("no")).toBe("no");
    expect(classifyText("Undo")).toBe("undo");
    expect(classifyText("yes cancel swimming")).toBe("other");
  });
});

describe("rate limit", async () => {
  const { decideRate } = await import("@/lib/assistant/rateLimit");
  it("notifies once, then drops silently", () => {
    expect(decideRate(20, 20)).toBe("ok");
    expect(decideRate(21, 20)).toBe("limited_notify");
    expect(decideRate(22, 20)).toBe("limited_silent");
  });
});
