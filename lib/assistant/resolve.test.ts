import { describe, expect, it, vi } from "vitest";
import { hasBlockingWarning, previewToolCall, resolveToolCall } from "@/lib/assistant/resolve";
import { needsConfirmation, confirmationText } from "@/lib/assistant/confirm";
import { classifyText } from "@/lib/assistant/inbound";
import { parseToolCall, llmTools } from "@/lib/assistant/tools";
import { UserFacingError, type Op } from "@/lib/assistant/ops";

vi.mock("@/lib/whatsapp", () => ({ sendText: vi.fn(), sendButtons: vi.fn() }));

const sam = { id: 3, name: "Sam", familyGroupId: 1, active: true, role: "CHILD", linkedUserId: null };
const roster = [
  sam,
  { id: 4, name: "Alex Smith", familyGroupId: 1, active: true, role: "ADULT", linkedUserId: "u2" },
  // The sender's own roster card: linked to env.ctx.user, named differently from them.
  { id: 5, name: "Dad", familyGroupId: 1, active: true, role: "ADULT", linkedUserId: "u1" },
];
const events = [
  {
    // Weekly swimming, Thursdays 16:00 London, started in November (GMT).
    id: 7,
    familyGroupId: 1,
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
    familyGroupId: 1,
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
    familyGroupId: 1,
    title: "Parents' evening",
    startAt: new Date("2026-12-18T18:00:00Z"),
    endAt: new Date("2026-12-18T19:00:00Z"),
    allDay: false,
    rrule: null,
    excludedStarts: [],
    participants: [],
  },
  {
    // Another family's event: never visible to family 1.
    id: 40,
    familyGroupId: 2,
    title: "Nativity",
    startAt: new Date("2026-12-21T14:00:00Z"),
    endAt: new Date("2026-12-21T15:00:00Z"),
    allDay: false,
    rrule: null,
    excludedStarts: [],
    participants: [],
  },
];
const shopping = [
  { id: 50, name: "Eggs", category: "GROCERIES", checked: false },
  { id: 51, name: "Bin bags", category: "OTHER", checked: false },
  { id: 52, name: "Onions", category: "GROCERIES", checked: false },
];
const rules = [
  {
    id: 3,
    familyGroupId: 1,
    name: "Swimming",
    trigger: "EVENT",
    matchKeywords: ["Swimming"],
    daysOfWeek: [],
    activeDuringHoliday: false,
    reminderLeadMinutes: 600,
    active: true,
    members: [{ ruleId: 3, familyMemberId: 3 }],
    items: [
      { text: "Towel", kind: "BRING", order: 0 },
      { text: "Goggles", kind: "BRING", order: 1 },
      { text: "Spare socks", kind: "BRING", order: 2 },
      { text: "Swim kit under uniform", kind: "WEAR", order: 3 },
    ],
  },
  { id: 99, familyGroupId: 2, name: "Ballet", trigger: "EVENT", matchKeywords: [], daysOfWeek: [], members: [], items: [] },
];
const memories = [
  { id: 12, familyGroupId: 1, category: "PERSON", text: "Sam is in Year 3 at St Mary's", familyMemberId: 3 },
  { id: 13, familyGroupId: 1, category: "PANTRY", text: "Olive oil", familyMemberId: null },
  { id: 90, familyGroupId: 2, category: "GENERAL", text: "Not ours", familyMemberId: null },
];

type Where = Record<string, unknown> & { id?: unknown; familyGroupId?: number };

vi.mock("@/lib/prisma", () => ({
  prisma: {
    calendarEvent: {
      findFirst: async ({ where }: { where: Where }) =>
        events.find((e) => e.id === where.id && e.familyGroupId === where.familyGroupId) ?? null,
      // lib/calendar.ts#listFamilyEventsInRange (the duplicate check)
      findMany: async ({ where }: { where: Where }) => events.filter((e) => e.familyGroupId === where.familyGroupId),
    },
    familyGroup: { findUniqueOrThrow: async () => ({ timezone: "Europe/London" }) },
    familyMember: { findMany: async () => roster },
    shoppingItem: { findMany: async () => shopping },
    packingRule: {
      findFirst: async ({ where }: { where: Where & { name?: { equals: string }; id?: number } }) =>
        rules.find(
          (r) =>
            r.familyGroupId === where.familyGroupId &&
            (where.id === undefined || r.id === where.id) &&
            (where.name === undefined || r.name.toLowerCase() === where.name.equals.toLowerCase())
        ) ?? null,
    },
    assistantMemory: {
      findMany: async ({ where }: { where: Where & { category?: string } }) =>
        memories.filter(
          (m) => m.familyGroupId === where.familyGroupId && (!where.category || m.category === where.category)
        ),
      findFirst: async ({ where }: { where: Where }) =>
        memories.find((m) => m.id === where.id && m.familyGroupId === where.familyGroupId) ?? null,
    },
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
        warnings: [],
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
        rrule: null,
        notes: null,
      },
      summary: "Add Dentist (Sam) on Tue 22 Dec at 15:00",
      warnings: [],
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
        rrule: null,
        notes: null,
      },
      summary: "Add Christmas with the Sowdens from Thu 24 Dec to Sun 27 Dec (all day)",
      warnings: [],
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
        warnings: [],
      },
    ]);
    expect(r.notes).toEqual(["Eggs is already on the list."]);
  });

  it("removes only items that exist", async () => {
    const r = await resolve("remove_shopping_items", { item_ids: [51, 404] });
    expect(r.proposals[0]).toEqual({
      op: { type: "remove_shopping_items", itemIds: [51] },
      summary: "Remove Bin bags from the shopping list",
      warnings: [],
    });
  });
});

const review = { ...env, mode: "review" as const };

async function resolveIn(e: typeof env | typeof review, name: string, input: unknown) {
  const call = parseToolCall(name, input);
  expect(call).not.toBeNull();
  return resolveToolCall(e, call!);
}

describe("add_event: repeat, notes and duplicates (docs/ASSISTANT_WEB.md §7.2)", () => {
  it("builds a weekly rrule ending on repeat_until, like the web editor", async () => {
    const r = await resolve("add_event", {
      title: "Swimming (school)",
      date: "2027-01-06",
      repeat: "weekly",
      repeat_until: "2027-02-10",
      participant_names: ["Sam"],
    });
    expect(r.proposals[0].op).toMatchObject({
      type: "add_event",
      allDay: true,
      startAt: "2027-01-06T00:00:00.000Z",
      rrule: "FREQ=WEEKLY;BYDAY=WE;UNTIL=20270210T235959Z",
    });
    expect(r.proposals[0].summary).toBe(
      "Add Swimming (school) (Sam) every Wednesday, all day, from Wed 6 Jan until Wed 10 Feb"
    );
  });

  it("keeps booking details in notes and location", async () => {
    const r = await resolve("add_event", {
      title: "Dinner at Luigi's",
      date: "2027-01-02",
      start_time: "19:30",
      duration_minutes: 120,
      location: "12 High Street, Oxford",
      notes: "Booking ref LUI-88213 · table for 4",
    });
    expect(r.proposals[0].op).toMatchObject({
      endAt: "2027-01-02T21:30:00.000Z",
      location: "12 High Street, Oxford",
      notes: "Booking ref LUI-88213 · table for 4",
      rrule: null,
    });
    expect(r.proposals[0].summary).toBe(
      "Add Dinner at Luigi's on Sat 2 Jan at 19:30 · 12 High Street, Oxford · Booking ref LUI-88213 · table for 4"
    );
  });

  it("rejects repeat_until without a repeat, and repeating multi-day events", async () => {
    await expect(resolve("add_event", { title: "X", date: "2027-01-06", repeat_until: "2027-02-10" })).rejects.toThrow(
      "How often"
    );
    await expect(
      resolve("add_event", { title: "X", date: "2027-01-06", end_date: "2027-01-08", repeat: "weekly" })
    ).rejects.toThrow("spans several days");
  });

  it("flags a same-titled event on the same day, including an occurrence of a repeating one", async () => {
    const r = await resolve("add_event", { title: "  parents'   EVENING", date: "2026-12-18", start_time: "17:00" });
    expect(r.proposals[0].warnings).toEqual([
      { code: "duplicate", text: "Looks like this is already on the calendar", blocking: false },
    ]);
    expect(r.proposals[0].summary).toBe("Add parents'   EVENING on Fri 18 Dec at 17:00 (looks like a duplicate)");

    const weekly = await resolveIn(review, "add_event", { title: "Swimming", date: "2027-01-07", start_time: "16:00" });
    expect(weekly.proposals[0].warnings.map((w) => w.code)).toEqual(["duplicate"]);
    expect(weekly.proposals[0].summary).not.toContain("duplicate"); // review mode: warning only
  });

  it("doesn't count another family's event, or a different day, as a duplicate", async () => {
    const r = await resolve("add_event", { title: "Nativity", date: "2026-12-21", start_time: "14:00" });
    expect(r.proposals[0].warnings).toEqual([]);
    const other = await resolve("add_event", { title: "Parents' evening", date: "2026-12-19", start_time: "18:00" });
    expect(other.proposals[0].warnings).toEqual([]);
  });

  it("makes a past date a blocking warning in review mode", async () => {
    const r = await resolveIn(review, "add_event", { title: "X", date: "2026-12-01" });
    expect(r.proposals[0].warnings).toEqual([
      { code: "past", text: "Tue 1 Dec is in the past. Which date did you mean?", blocking: true },
    ]);
    expect(hasBlockingWarning(r.proposals)).toBe(true);
  });
});

describe("add_shopping_items: on-list and pantry", () => {
  it("message mode keeps skipping what's on the list and warns about pantry items", async () => {
    const r = await resolve("add_shopping_items", {
      items: [{ name: "beef mince" }, { name: "onion" }, { name: "olive oil" }],
      from_recipe: "Lasagne",
    });
    expect(r.proposals[0].op).toEqual({
      type: "add_shopping_items",
      items: [
        { name: "Beef mince", category: "GROCERIES" },
        { name: "Olive oil", category: "GROCERIES" },
      ],
    });
    expect(r.proposals[0].summary).toBe("Add Beef mince, Olive oil to the shopping list (from Lasagne)");
    expect(r.proposals[0].warnings).toEqual([
      { code: "pantry", text: "Olive oil: you always have this", blocking: false },
    ]);
    expect(r.notes).toEqual(["Onion is already on the list."]);
  });

  it("review mode keeps on-list items as proposals with an on_list warning", async () => {
    const r = await resolveIn(review, "add_shopping_items", { items: [{ name: "Onions" }] });
    expect(r.proposals[0].op).toEqual({ type: "add_shopping_items", items: [{ name: "Onions", category: "GROCERIES" }] });
    expect(r.proposals[0].warnings).toEqual([
      { code: "on_list", text: "Onions is already on the list", blocking: false },
    ]);
  });
});

describe("add_todo", () => {
  it("defaults to every active adult as one shared to-do", async () => {
    const r = await resolve("add_todo", { text: "return trip permission slip", due_date: "2026-12-21" });
    expect(r.proposals[0]).toEqual({
      op: { type: "add_todo", text: "Return trip permission slip", memberIds: [4, 5], dueDate: "2026-12-21", priority: false },
      summary: "Add to-do for Alex Smith & Dad: Return trip permission slip (due Mon 21 Dec)",
      warnings: [],
    });
  });

  it("narrows to one named member ('me' = the sender's card)", async () => {
    const r = await resolve("add_todo", { text: "Pay for trip", member_names: ["me"], priority: true });
    expect(r.proposals[0].op).toMatchObject({ memberIds: [5], dueDate: null, priority: true });
    expect(r.proposals[0].summary).toBe("Add to-do for Dad: Pay for trip (priority)");
  });

  it("refuses a past due date (blocking warning in review mode)", async () => {
    await expect(resolve("add_todo", { text: "X", due_date: "2026-12-14" })).rejects.toThrow("has already passed");
    const r = await resolveIn(review, "add_todo", { text: "X", due_date: "2026-12-14" });
    expect(r.proposals[0].warnings.map((w) => [w.code, w.blocking])).toEqual([["past", true]]);
  });

  it("allows a due date of today", async () => {
    const r = await resolve("add_todo", { text: "X", due_date: "2026-12-15" });
    expect(r.proposals[0].warnings).toEqual([]);
  });
});

describe("save_packing_rule", () => {
  it("creates an event rule, summarised from the resolved rule", async () => {
    const r = await resolve("save_packing_rule", {
      name: "Football",
      trigger: { type: "event" },
      member_names: ["Sam"],
      bring: ["shin pads", "water bottle", "Shin pads"],
      wear: ["Football boots"],
    });
    expect(r.proposals[0].op).toEqual({
      type: "create_packing_rule",
      rule: {
        name: "Football",
        trigger: "EVENT",
        matchKeywords: ["Football"],
        daysOfWeek: [],
        memberIds: [3],
        items: [
          { text: "Shin pads", kind: "BRING" },
          { text: "Water bottle", kind: "BRING" },
          { text: "Football boots", kind: "WEAR" },
        ],
        activeDuringHoliday: false,
        reminderLeadMinutes: null,
        active: true,
      },
    });
    expect(r.proposals[0].summary).toBe(
      "Remember for Sam, on Football days: bring shin pads, water bottle; wear football boots"
    );
  });

  it("an existing name (case-insensitive) without rule_id becomes a replace with a diff", async () => {
    const r = await resolve("save_packing_rule", {
      name: "swimming",
      trigger: { type: "event" },
      bring: ["Towel", "Goggles", "Wet bag"],
      wear: ["Swim kit under uniform"],
    });
    const op = r.proposals[0].op;
    expect(op).toMatchObject({ type: "replace_packing_rule", ruleId: 3 });
    // Omitted members/keywords keep the stored ones; reminder lead time is carried over.
    expect(op.type === "replace_packing_rule" && op.rule).toMatchObject({
      name: "Swimming",
      memberIds: [3],
      matchKeywords: ["Swimming"],
      reminderLeadMinutes: 600,
    });
    expect(r.proposals[0].summary).toBe("Update packing rule Swimming: + wet bag, − spare socks");
  });

  it("updates by rule_id and reports member changes", async () => {
    const r = await resolve("save_packing_rule", {
      rule_id: 3,
      name: "Swimming",
      trigger: { type: "event" },
      member_names: [],
      bring: ["Towel", "Goggles", "Spare socks"],
      wear: ["Swim kit under uniform"],
    });
    expect(r.proposals[0].summary).toBe("Update packing rule Swimming: now for whoever the event is for");
  });

  it("refuses an update that changes nothing", async () => {
    await expect(
      resolve("save_packing_rule", {
        rule_id: 3,
        name: "Swimming",
        trigger: { type: "event" },
        bring: ["towel", "goggles", "spare socks"],
        wear: ["swim kit under uniform"],
      })
    ).rejects.toThrow("already says that");
  });

  it("weekdays rules need members", async () => {
    const input = { name: "School day", trigger: { type: "weekdays", days: ["friday", "monday"] }, bring: ["Book bag"] };
    await expect(resolve("save_packing_rule", input)).rejects.toThrow("Who is the School day packing list for?");
    const r = await resolveIn(review, "save_packing_rule", input);
    expect(r.proposals[0].warnings).toEqual([
      { code: "needs_member", text: "Who is the School day packing list for?", blocking: true },
    ]);
    const ok = await resolve("save_packing_rule", { ...input, member_names: ["Sam"] });
    expect(ok.proposals[0].op).toMatchObject({ rule: { trigger: "WEEKDAYS", daysOfWeek: [1, 5], matchKeywords: [] } });
    expect(ok.proposals[0].summary).toBe("Remember for Sam, every Mon, Fri (School day): bring book bag");
  });

  it("weekdays rules need at least one day (tool schema)", () => {
    expect(parseToolCall("save_packing_rule", { name: "X", trigger: { type: "weekdays", days: [] }, bring: ["Y"] })).toBeNull();
  });

  it("needs at least one item, and rejects another family's rule id", async () => {
    await expect(resolve("save_packing_rule", { name: "X", trigger: { type: "event" } })).rejects.toThrow(
      "What should be on the X packing list?"
    );
    await expect(
      resolve("save_packing_rule", { rule_id: 99, name: "Ballet", trigger: { type: "event" }, bring: ["Shoes"] })
    ).rejects.toThrow("I couldn't find that packing rule.");
  });
});

describe("delete_packing_rule, remember, forget", () => {
  it("deletes only the family's own rule", async () => {
    const r = await resolve("delete_packing_rule", { rule_id: 3 });
    expect(r.proposals[0]).toEqual({
      op: { type: "delete_packing_rule", ruleId: 3 },
      summary: "Delete the Swimming packing rule (bring towel, goggles, spare socks; wear swim kit under uniform)",
      warnings: [],
    });
    await expect(resolve("delete_packing_rule", { rule_id: 99 })).rejects.toThrow("couldn't find");
  });

  it("remembers a fact about a member, and pantry items by name", async () => {
    const r = await resolve("remember", { text: "Sam's class is Oak", category: "person", member_name: "sam" });
    expect(r.proposals[0]).toEqual({
      op: { type: "add_memory", text: "Sam's class is Oak", category: "PERSON", memberId: 3 },
      summary: "Remember about Sam: Sam's class is Oak",
      warnings: [],
    });
    const pantry = await resolve("remember", { text: "SALT", category: "pantry" });
    expect(pantry.proposals[0].op).toMatchObject({ text: "Salt", category: "PANTRY", memberId: null });
    expect(pantry.proposals[0].summary).toBe("Remember you always have salt");
  });

  it("doesn't remember the same fact twice", async () => {
    const r = await resolve("remember", { text: "olive oil", category: "pantry" });
    expect(r).toEqual({ proposals: [], notes: ["I already remember that."] });
    const web = await resolveIn(review, "remember", { text: "olive oil", category: "pantry" });
    expect(web.proposals[0].warnings.map((w) => w.code)).toEqual(["duplicate"]);
  });

  it("forgets only the family's own memory", async () => {
    const r = await resolve("forget", { memory_id: 12 });
    expect(r.proposals[0]).toEqual({
      op: { type: "delete_memory", memoryId: 12 },
      summary: 'Forget "Sam is in Year 3 at St Mary\'s"',
      warnings: [],
    });
    await expect(resolve("forget", { memory_id: 90 })).rejects.toThrow("couldn't find that household fact");
  });
});

describe("add_packing_extras", () => {
  it("adds one-off items for named members, linked to the family's event", async () => {
    const r = await resolve("add_packing_extras", {
      date: "2026-12-18",
      member_names: ["Sam"],
      items: [
        { text: "£1 donation", kind: "bring" },
        { text: "Christmas jumper", kind: "wear" },
      ],
      event_id: 12,
    });
    expect(r.proposals[0]).toEqual({
      op: {
        type: "add_packing_extras",
        date: "2026-12-18",
        memberIds: [3],
        items: [
          { text: "£1 donation", kind: "BRING" },
          { text: "Christmas jumper", kind: "WEAR" },
        ],
        eventId: 12,
      },
      summary: "Pack for Sam on Fri 18 Dec (Parents' evening): bring £1 donation; wear christmas jumper",
      warnings: [],
    });
  });

  it("rejects another family's event and unknown members", async () => {
    const base = { date: "2026-12-21", member_names: ["Sam"], items: [{ text: "X", kind: "bring" }] };
    await expect(resolve("add_packing_extras", { ...base, event_id: 40 })).rejects.toThrow("couldn't find that event");
    await expect(resolve("add_packing_extras", { ...base, member_names: ["Zed"] })).rejects.toThrow('"Zed"');
  });

  it("missing members and past dates are blocking warnings in review mode", async () => {
    const input = { date: "2026-12-14", items: [{ text: "X", kind: "bring" }] };
    await expect(resolve("add_packing_extras", input)).rejects.toThrow("has already passed");
    const r = await resolveIn(review, "add_packing_extras", input);
    expect(r.proposals[0].warnings.map((w) => w.code)).toEqual(["past", "needs_member"]);
    expect(hasBlockingWarning(r.proposals)).toBe(true);
  });
});

describe("previewToolCall (web drafts)", () => {
  it("turns a UserFacingError into one proposal-less draft with a blocking invalid warning", async () => {
    const call = parseToolCall("forget", { memory_id: 90 })!;
    expect(await previewToolCall(env, call)).toEqual([
      {
        call,
        summary: "Forget household fact 90",
        proposals: [],
        warnings: [{ code: "invalid", text: "I couldn't find that household fact.", blocking: true }],
        notes: [],
      },
    ]);
  });

  it("splits a recipe into one draft per distinct item, each with its own warnings", async () => {
    const call = parseToolCall("add_shopping_items", {
      items: [{ name: "Beef mince" }, { name: "onions" }, { name: "Olive oil" }, { name: "beef mince" }],
      from_recipe: "Lasagne",
    })!;
    const previews = await previewToolCall(env, call);
    expect(previews.map((p) => p.call)).toEqual([
      { name: "add_shopping_items", input: { items: [{ name: "Beef mince" }], from_recipe: "Lasagne" } },
      { name: "add_shopping_items", input: { items: [{ name: "onions" }], from_recipe: "Lasagne" } },
      { name: "add_shopping_items", input: { items: [{ name: "Olive oil" }], from_recipe: "Lasagne" } },
    ]);
    expect(previews.map((p) => p.summary)).toEqual([
      "Add Beef mince to the shopping list (from Lasagne)",
      "Add Onions to the shopping list (from Lasagne)",
      "Add Olive oil to the shopping list (from Lasagne)",
    ]);
    expect(previews.map((p) => p.warnings.map((w) => w.code))).toEqual([[], ["on_list"], ["pantry"]]);
    expect(previews.every((p) => p.proposals.length === 1)).toBe(true);
  });

  it("returns nothing for non-mutating tools", async () => {
    expect(await previewToolCall(env, parseToolCall("list_shopping", {})!)).toEqual([]);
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
      "add_gift_ideas",
      "add_packing_extras",
      "add_shopping_items",
      "add_todo",
      "answer_question",
      "ask_clarification",
      "cancel_event",
      "delete_packing_rule",
      "forget",
      "list_shopping",
      "move_event",
      "remember",
      "remove_gift_idea",
      "remove_shopping_items",
      "save_birthday",
      "save_packing_rule",
      "update_gift_idea",
    ]);
    // Every id-taking tool names exactly one id: nothing takes a filter or "all".
    for (const tool of llmTools) {
      const props = Object.keys((tool.function.parameters as { properties?: object }).properties ?? {});
      expect(props.some((p) => /all|filter|where|query/i.test(p))).toBe(false);
    }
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
