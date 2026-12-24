import { beforeEach, describe, expect, it, vi } from "vitest";
import { DateTime } from "luxon";

// getPackingList runs the real lib/calendar.ts (so cancelled events and excluded occurrences
// go through the same code every view uses) over this in-memory stand-in.
const db = vi.hoisted(() => ({
  holidayMode: false,
  events: [] as Record<string, unknown>[],
  rules: [] as Record<string, unknown>[],
  extras: [] as Record<string, unknown>[],
  extrasQuery: null as unknown,
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    familyGroup: {
      findUniqueOrThrow: async () => ({ timezone: "Europe/London", holidayMode: db.holidayMode }),
    },
    familyMember: {
      findMany: async () => [
        { id: 1, name: "Alex", role: "ADULT" },
        { id: 2, name: "Sam", role: "CHILD" },
        { id: 3, name: "Mia", role: "CHILD" },
      ],
    },
    packingRule: { findMany: async () => db.rules },
    packingExtra: {
      findMany: async (query: unknown) => {
        db.extrasQuery = query;
        return db.extras;
      },
    },
    calendarEvent: {
      findMany: async ({ where }: { where: { cancelledAt?: null; id?: { in: number[] } } }) =>
        db.events.filter(
          (e) => (where.cancelledAt !== null || e.cancelledAt == null) && (!where.id || where.id.in.includes(e.id as number))
        ),
    },
  },
}));

import {
  buildPackingList,
  familyToday,
  formatPackingMessage,
  getPackingList,
  getPackingPreview,
  todayInZone,
  ruleTargets,
  type BuildPackingListInput,
  type PackingList,
  type PackingRuleLike,
} from "@/lib/packing";

const ALEX = { id: 1, name: "Alex", role: "ADULT" as const };
const SAM = { id: 2, name: "Sam", role: "CHILD" as const };
const MIA = { id: 3, name: "Mia", role: "CHILD" as const };

type Items = { bring?: string[]; wear?: string[]; do?: string[] };

function items(spec: Items) {
  const all = [
    ...(spec.bring ?? []).map((text) => ({ text, kind: "BRING" as const })),
    ...(spec.wear ?? []).map((text) => ({ text, kind: "WEAR" as const })),
    ...(spec.do ?? []).map((text) => ({ text, kind: "DO" as const })),
  ];
  return all.map((item, order) => ({ ...item, order }));
}

function eventRule(id: number, name: string, spec: Items, opts: { keywords?: string[]; members?: number[]; active?: boolean } = {}): PackingRuleLike {
  return {
    id,
    name,
    trigger: "EVENT",
    matchKeywords: opts.keywords ?? [name.toLowerCase()],
    daysOfWeek: [],
    activeDuringHoliday: false,
    active: opts.active ?? true,
    items: items(spec),
    members: (opts.members ?? []).map((familyMemberId) => ({ familyMemberId })),
  };
}

function weekdayRule(id: number, name: string, days: number[], members: number[], spec: Items, activeDuringHoliday = false): PackingRuleLike {
  return {
    id,
    name,
    trigger: "WEEKDAYS",
    matchKeywords: [],
    daysOfWeek: days,
    activeDuringHoliday,
    active: true,
    items: items(spec),
    members: members.map((familyMemberId) => ({ familyMemberId })),
  };
}

function occurrence(eventId: number, title: string, participants: { id: number; name: string }[], start = "2026-12-16T16:00:00Z") {
  return { eventId, title, startAt: new Date(start), participants };
}

// Wed 16 Dec 2026.
function build(overrides: Partial<BuildPackingListInput>): PackingList {
  return buildPackingList({
    date: "2026-12-16",
    members: [ALEX, SAM, MIA],
    rules: [],
    occurrences: [],
    extras: [],
    holidayMode: false,
    suggestions: new Map(),
    ...overrides,
  });
}

const texts = (list: PackingList, name: string, kind: "bring" | "wear" | "do" = "bring") =>
  list.members.find((m) => m.name === name)?.[kind].map((l) => l.text) ?? [];
const names = (list: PackingList) => list.members.map((m) => m.name);

const swimming = eventRule(1, "Swimming", { bring: ["Towel", "Goggles"], wear: ["Swim kit under uniform"] });

describe("ruleTargets (docs/ASSISTANT_WEB.md §6.1 table)", () => {
  it("rule members empty, participants set -> the participants", () => expect(ruleTargets([], [2, 3])).toEqual([2, 3]));
  it("both set -> the intersection", () => expect(ruleTargets([2], [2, 3])).toEqual([2]));
  it("both set, no overlap -> nobody", () => expect(ruleTargets([2], [3])).toEqual([]));
  it("household event -> the rule's members", () => expect(ruleTargets([2], [])).toEqual([2]));
  it("neither -> nobody", () => expect(ruleTargets([], [])).toEqual([]));
});

describe("buildPackingList: EVENT rule targeting", () => {
  it("applies a memberless rule to the event's participants", () => {
    const list = build({ rules: [swimming], occurrences: [occurrence(7, "Swimming", [SAM])] });
    expect(names(list)).toEqual(["Sam"]);
    expect(texts(list, "Sam")).toEqual(["Towel", "Goggles"]);
    expect(texts(list, "Sam", "wear")).toEqual(["Swim kit under uniform"]);
    expect(list.members[0].reasons).toEqual(["Swimming"]);
    expect(list.members[0].bring[0].sources).toEqual([{ type: "rule", ruleId: 1, ruleName: "Swimming", eventId: 7 }]);
  });

  it("applies only to the overlap when both rule members and participants are set", () => {
    const rule = eventRule(1, "Swimming", { bring: ["Towel"] }, { members: [SAM.id] });
    const both = build({ rules: [rule], occurrences: [occurrence(7, "Swimming", [SAM, MIA])] });
    expect(names(both)).toEqual(["Sam"]);
    const none = build({ rules: [rule], occurrences: [occurrence(7, "Swimming", [MIA])] });
    expect(none.members).toEqual([]);
  });

  it("applies to the rule's members for a household event", () => {
    const rule = eventRule(1, "Swimming", { bring: ["Towel"] }, { members: [SAM.id, MIA.id] });
    const list = build({ rules: [rule], occurrences: [occurrence(7, "Family swimming", [])] });
    expect(names(list)).toEqual(["Sam", "Mia"]);
  });

  it("targets nobody when neither side says who, and reports the event as unassigned", () => {
    const list = build({ rules: [swimming], occurrences: [occurrence(7, "Family swimming", [])] });
    expect(list.members).toEqual([]);
    expect(list.unassignedEvents).toEqual([{ eventId: 7, title: "Family swimming", ruleIds: [1] }]);
  });

  it("uses whole-word keyword matching, several keywords per rule, and falls back to the name", () => {
    const multi = eventRule(1, "Swimming", { bring: ["Towel"] }, { keywords: ["swim", "swimming", "pool"] });
    expect(names(build({ rules: [multi], occurrences: [occurrence(7, "Pool party", [SAM])] }))).toEqual(["Sam"]);
    expect(build({ rules: [multi], occurrences: [occurrence(7, "Swimmer awards", [SAM])] }).members[0]?.bring ?? []).toEqual([]);
    const noKeywords = eventRule(2, "PE", { bring: ["PE kit"] }, { keywords: [] });
    expect(texts(build({ rules: [noKeywords], occurrences: [occurrence(8, "Sam PE day", [SAM])] }), "Sam")).toEqual(["PE kit"]);
    expect(build({ rules: [noKeywords], occurrences: [occurrence(8, "Recipe club", [SAM])] }).members[0]?.bring ?? []).toEqual([]);
  });

  it("ignores inactive rules", () => {
    const list = build({ rules: [{ ...swimming, active: false }], occurrences: [occurrence(7, "Swimming", [SAM])] });
    expect(list.members[0].bring).toEqual([]);
    expect(list.members[0].eventsWithoutRules).toEqual([{ eventId: 7, title: "Swimming" }]);
  });
});

describe("buildPackingList: WEEKDAYS rules and holiday mode", () => {
  const schoolDay = weekdayRule(5, "School day", [1, 2, 3, 4, 5], [SAM.id, MIA.id], { bring: ["Book bag", "Water bottle"] });

  it("applies on listed weekdays to its members", () => {
    const list = build({ rules: [schoolDay] });
    expect(names(list)).toEqual(["Sam", "Mia"]);
    expect(texts(list, "Mia")).toEqual(["Book bag", "Water bottle"]);
    expect(list.members[0].reasons).toEqual(["School day"]);
  });

  it("doesn't apply on other weekdays", () => {
    expect(build({ rules: [schoolDay], date: "2026-12-19" }).members).toEqual([]); // Saturday
    const sunday = weekdayRule(6, "Church", [0], [SAM.id], { wear: ["Smart shoes"] });
    expect(names(build({ rules: [sunday], date: "2026-12-20" }))).toEqual(["Sam"]);
  });

  it("is off in holiday mode unless activeDuringHoliday", () => {
    expect(build({ rules: [schoolDay], holidayMode: true }).members).toEqual([]);
    const medicine = weekdayRule(7, "Inhaler", [3], [SAM.id], { bring: ["Inhaler"] }, true);
    expect(texts(build({ rules: [schoolDay, medicine], holidayMode: true }), "Sam")).toEqual(["Inhaler"]);
  });
});

describe("buildPackingList: merging", () => {
  it("applies every matching rule and de-duplicates lines case-insensitively, merging sources", () => {
    const schoolDay = weekdayRule(5, "School day", [3], [SAM.id], { bring: ["Water bottle"] });
    const swim = eventRule(1, "Swimming", { bring: ["Towel", "water bottle"] });
    const lessons = eventRule(2, "Lessons", { bring: ["TOWEL"], do: ["Sign reading record"] }, { keywords: ["lesson"] });
    const list = build({ rules: [schoolDay, swim, lessons], occurrences: [occurrence(7, "Swimming lesson", [SAM])] });
    const sam = list.members[0];
    expect(sam.bring.map((l) => l.text)).toEqual(["Water bottle", "Towel"]);
    expect(sam.bring[0].sources.map((s) => (s.type === "rule" ? s.ruleId : null))).toEqual([5, 1]);
    expect(sam.bring[1].sources.map((s) => (s.type === "rule" ? s.ruleId : null))).toEqual([1, 2]);
    expect(texts(list, "Sam", "do")).toEqual(["Sign reading record"]);
    expect(sam.reasons).toEqual(["School day", "Swimming lesson"]);
  });

  it("keeps the same text under different kinds as separate lines", () => {
    const rule = eventRule(1, "Swimming", { bring: ["Swim kit"], wear: ["Swim kit"] });
    const list = build({ rules: [rule], occurrences: [occurrence(7, "Swimming", [SAM])] });
    expect(texts(list, "Sam")).toEqual(["Swim kit"]);
    expect(texts(list, "Sam", "wear")).toEqual(["Swim kit"]);
  });

  it("de-duplicates per member, not across members", () => {
    const list = build({ rules: [swimming], occurrences: [occurrence(7, "Swimming", [SAM, MIA])] });
    expect(texts(list, "Sam")).toEqual(["Towel", "Goggles"]);
    expect(texts(list, "Mia")).toEqual(["Towel", "Goggles"]);
  });

  it("adds extras for their member, linked to their event's title", () => {
    const list = build({
      occurrences: [occurrence(9, "Christmas jumper day", [SAM], "2026-12-16T00:00:00Z")],
      extras: [
        { id: 40, familyMemberId: SAM.id, text: "Christmas jumper", kind: "WEAR", eventId: 9 },
        { id: 41, familyMemberId: SAM.id, text: "£1 donation", kind: "BRING", eventId: 9 },
        { id: 42, familyMemberId: MIA.id, text: "Packed lunch", kind: "BRING", eventId: null },
      ],
    });
    const sam = list.members.find((m) => m.name === "Sam")!;
    expect(sam.wear.map((l) => l.text)).toEqual(["Christmas jumper"]);
    expect(sam.bring[0].sources).toEqual([{ type: "extra", extraId: 41, eventId: 9 }]);
    expect(sam.reasons).toEqual(["Christmas jumper day"]);
    // An event with extras already has a packing list for that member.
    expect(sam.eventsWithoutRules).toEqual([]);
    expect(texts(list, "Mia")).toEqual(["Packed lunch"]);
  });
});

describe("buildPackingList: who's included", () => {
  it("omits members with nothing and includes adults only when targeted", () => {
    expect(build({}).members).toEqual([]);
    const gym = eventRule(1, "Gym", { bring: ["Gym bag"] });
    expect(names(build({ rules: [gym], occurrences: [occurrence(7, "Gym", [ALEX])] }))).toEqual(["Alex"]);
  });

  it("lists children's unmatched events as prompts, but not adults'", () => {
    const list = build({ occurrences: [occurrence(7, "Football", [SAM, ALEX]), occurrence(8, "Dentist", [ALEX])] });
    expect(names(list)).toEqual(["Sam"]);
    expect(list.members[0].eventsWithoutRules).toEqual([{ eventId: 7, title: "Football" }]);
    expect(list.members[0].bring).toEqual([]);
  });

  it("shows a kitSuggestion as suggestion lines only for events no rule matches", () => {
    const suggestions = new Map([
      [7, "boots, shin pads"],
      [8, "should not appear"],
    ]);
    const list = build({
      rules: [swimming],
      suggestions,
      occurrences: [occurrence(7, "Football", [SAM]), occurrence(8, "Swimming", [SAM], "2026-12-16T17:00:00Z")],
    });
    const sam = list.members[0];
    expect(sam.bring.map((l) => l.text)).toEqual(["boots", "shin pads", "Towel", "Goggles"]);
    expect(sam.bring[0].sources).toEqual([{ type: "suggestion", eventId: 7, eventTitle: "Football" }]);
    expect(sam.eventsWithoutRules).toEqual([{ eventId: 7, title: "Football" }]);
  });

  it("ignores members not on the (active) roster", () => {
    const rule = weekdayRule(5, "School day", [3], [99], { bring: ["Book bag"] });
    expect(build({ rules: [rule] }).members).toEqual([]);
  });
});

describe("getPackingList (loader)", () => {
  const wednesday = (time: string) => DateTime.fromISO(`2026-12-16T${time}`, { zone: "Europe/London" }).toJSDate();
  const participants = (...members: { id: number; name: string }[]) =>
    members.map((m) => ({ familyMember: { ...m, color: "blue" } }));

  beforeEach(() => {
    db.holidayMode = false;
    db.rules = [
      { ...eventRule(1, "Swimming", { bring: ["Towel"] }), reminderLeadMinutes: null },
      { ...weekdayRule(5, "School day", [1, 2, 3, 4, 5], [SAM.id], { bring: ["Book bag"] }), reminderLeadMinutes: null },
    ];
    db.extras = [];
    db.events = [];
  });

  it("drops excluded occurrences and cancelled events (via lib/calendar.ts)", async () => {
    const weeklyStart = DateTime.fromISO("2026-12-02T16:00", { zone: "Europe/London" });
    db.events = [
      {
        id: 7,
        title: "Swimming",
        notes: null,
        location: null,
        allDay: false,
        startAt: weeklyStart.toJSDate(),
        endAt: weeklyStart.plus({ hours: 1 }).toJSDate(),
        rrule: "FREQ=WEEKLY",
        excludedStarts: [wednesday("16:00")],
        cancelledAt: null,
        kitSuggestion: null,
        participants: participants(SAM),
      },
      {
        id: 8,
        title: "Swimming gala",
        notes: null,
        location: null,
        allDay: false,
        startAt: wednesday("18:00"),
        endAt: wednesday("19:00"),
        rrule: null,
        excludedStarts: [],
        cancelledAt: new Date(),
        kitSuggestion: null,
        participants: participants(MIA),
      },
    ];
    const list = await getPackingList(1, "2026-12-16");
    expect(list.date).toBe("2026-12-16");
    expect(list.members.map((m) => [m.name, m.bring.map((l) => l.text)])).toEqual([["Sam", ["Book bag"]]]);

    // The next week's occurrence isn't excluded.
    const next = await getPackingList(1, "2026-12-23");
    expect(next.members.map((m) => [m.name, m.bring.map((l) => l.text)])).toEqual([["Sam", ["Book bag", "Towel"]]]);
  });

  it("reads holiday mode, extras for the family-local day, and cached suggestions", async () => {
    db.holidayMode = true;
    db.events = [
      {
        id: 9,
        title: "Football",
        notes: null,
        location: null,
        allDay: false,
        startAt: wednesday("10:00"),
        endAt: wednesday("11:00"),
        rrule: null,
        excludedStarts: [],
        cancelledAt: null,
        kitSuggestion: "boots",
        participants: participants(SAM),
      },
    ];
    db.extras = [{ id: 1, familyMemberId: MIA.id, text: "Cake", kind: "BRING", eventId: null }];
    const list = await getPackingList(1, "2026-12-16");
    expect(list.members.map((m) => [m.name, m.bring.map((l) => l.text)])).toEqual([
      ["Sam", ["boots"]],
      ["Mia", ["Cake"]],
    ]);
    expect(db.extrasQuery).toMatchObject({ where: { familyGroupId: 1, date: wednesday("00:00") } });
  });

  it("rejects an invalid date", async () => {
    await expect(getPackingList(1, "2026-13-45")).rejects.toThrow("Invalid date");
  });

  it("previews the evening and morning messages with the day's events as the summary", async () => {
    db.events = [
      {
        id: 7,
        title: "Swimming",
        notes: null,
        location: null,
        allDay: false,
        startAt: wednesday("16:00"),
        endAt: wednesday("17:00"),
        rrule: null,
        excludedStarts: [],
        cancelledAt: null,
        kitSuggestion: null,
        participants: participants(SAM),
      },
    ];
    const evening = await getPackingPreview(1, "2026-12-16", "evening");
    expect(evening.split("\n")).toEqual([
      "🎒 Pack tonight for Wednesday",
      "Sam (School day, Swimming)",
      "• Book bag • Towel",
      "📅 Wednesday:",
      "• 16:00 Swimming (Sam)",
    ]);
    const morning = await getPackingPreview(1, "2026-12-16", "morning");
    expect(morning).toContain("In the bag? • Book bag • Towel");
  });
});

describe("todayInZone / familyToday", () => {
  it("uses the family's timezone, not UTC", () => {
    // 23:30 UTC on 16 Dec is already 17 Dec in Auckland, still 16 Dec in London.
    const now = new Date("2026-12-16T23:30:00Z");
    expect(todayInZone("Europe/London", now)).toBe("2026-12-16");
    expect(todayInZone("Pacific/Auckland", now)).toBe("2026-12-17");
  });

  it("familyToday reads the family's timezone", async () => {
    expect(await familyToday(1, new Date("2026-06-30T23:30:00Z"))).toBe("2026-07-01");
  });
});

describe("formatPackingMessage (docs/ASSISTANT_WEB.md §6.4)", () => {
  const swimmingDay = build({
    rules: [eventRule(1, "Swimming", { bring: ["Towel", "Goggles", "Wet bag"], wear: ["Swim kit under uniform"] })],
    occurrences: [occurrence(7, "Swimming", [SAM])],
  });

  it("evening: bring as bullets, wear as tomorrow morning's heads-up", () => {
    expect(formatPackingMessage(swimmingDay, "evening")).toBe(
      [
        "🎒 Pack tonight for Wednesday",
        "Sam (Swimming)",
        "• Towel • Goggles • Wet bag",
        "Tomorrow morning: wear swim kit under uniform",
      ].join("\n")
    );
  });

  it("morning: wear first, then a bring recap and to-dos", () => {
    const list = build({
      rules: [eventRule(1, "Swimming", { bring: ["Towel"], wear: ["Swim kit under uniform"], do: ["Sign reading record"] })],
      occurrences: [occurrence(7, "Swimming", [SAM])],
    });
    expect(formatPackingMessage(list, "morning")).toBe(
      [
        "☀️ Good morning! Packing for today, Wednesday",
        "Sam (Swimming)",
        "Wear: swim kit under uniform",
        "In the bag? • Towel",
        "Don't forget: sign reading record",
      ].join("\n")
    );
  });

  it("evening lists to-dos and keeps acronyms; members with nothing for the mode are skipped", () => {
    const list = build({
      rules: [
        eventRule(1, "PE", { bring: ["PE kit"], do: ["Sign reading record"] }),
        eventRule(2, "Mufti", { wear: ["Own clothes"] }),
      ],
      occurrences: [occurrence(7, "PE", [SAM]), occurrence(8, "Mufti day", [MIA])],
    });
    expect(formatPackingMessage(list, "evening")).toBe(
      [
        "🎒 Pack tonight for Wednesday",
        "Sam (PE)",
        "• PE kit",
        "To do: sign reading record",
        "Mia (Mufti day)",
        "Tomorrow morning: wear own clothes",
      ].join("\n")
    );
    const onlyBring = build({ rules: [eventRule(1, "PE", { bring: ["PE kit"] })], occurrences: [occurrence(7, "PE", [SAM])] });
    expect(formatPackingMessage(onlyBring, "morning")).toContain("In the bag? • PE kit");
  });

  it("flags unconfirmed suggestions and says when there's nothing to pack", () => {
    const suggested = build({ suggestions: new Map([[7, "boots"]]), occurrences: [occurrence(7, "Football", [SAM])] });
    expect(formatPackingMessage(suggested, "evening")).toContain("• boots (suggested)");
    expect(formatPackingMessage(build({}), "evening")).toBe("🎒 Pack tonight for Wednesday\nNothing extra to pack.");
  });

  it("appends a day summary in local time", () => {
    const text = formatPackingMessage(swimmingDay, "morning", {
      daySummary: [
        { title: "Swimming", startAt: new Date("2026-12-16T16:00:00Z"), allDay: false, participants: [SAM] as never },
        { title: "Christmas jumper day", startAt: new Date("2026-12-16T00:00:00Z"), allDay: true, participants: [] },
      ],
    });
    expect(text.split("\n").slice(-3)).toEqual(["📅 Today:", "• All day Christmas jumper day", "• 16:00 Swimming (Sam)"]);
  });
});

describe("packingRuleSchema", () => {
  const base = { name: "School day", items: [{ text: "Book bag", kind: "BRING" }] };
  it("requires members and days for WEEKDAYS rules", async () => {
    const { packingRuleSchema } = await import("@/lib/schemas");
    expect(packingRuleSchema.safeParse({ ...base, trigger: "WEEKDAYS", daysOfWeek: [1] }).success).toBe(false);
    expect(packingRuleSchema.safeParse({ ...base, trigger: "WEEKDAYS", memberIds: [2] }).success).toBe(false);
    const ok = packingRuleSchema.parse({ ...base, trigger: "WEEKDAYS", memberIds: [2, 2], daysOfWeek: [5, 1, 1] });
    expect(ok).toMatchObject({ memberIds: [2], daysOfWeek: [1, 5], activeDuringHoliday: false, active: true });
  });
  it("lets EVENT rules have no members and needs at least one item", async () => {
    const { packingRuleSchema } = await import("@/lib/schemas");
    expect(packingRuleSchema.parse({ ...base, name: " Swimming ", trigger: "EVENT" })).toMatchObject({
      name: "Swimming",
      matchKeywords: [],
      memberIds: [],
    });
    expect(packingRuleSchema.safeParse({ ...base, trigger: "EVENT", items: [] }).success).toBe(false);
  });
});
