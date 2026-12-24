import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

/**
 * Inverse round-trips for the assistant's packing/memory/to-do ops (docs/ASSISTANT_WEB.md
 * §7.2): execute an op, check its inverse validates against opSchema (findUndoTarget parses
 * stored inverses with it), run the inverse, and check the data is back where it started.
 * The domain libs are replaced by a small in-memory store.
 */

type Rule = {
  id: number;
  familyGroupId: number;
  name: string;
  trigger: "EVENT" | "WEEKDAYS";
  matchKeywords: string[];
  daysOfWeek: number[];
  activeDuringHoliday: boolean;
  reminderLeadMinutes: number | null;
  active: boolean;
  source: "MANUAL" | "ASSISTANT";
  items: { text: string; kind: string; order: number }[];
  members: { familyMemberId: number }[];
};
type Memory = { id: number; familyGroupId: number; text: string; category: string; familyMemberId: number | null; source: string };

const store = vi.hoisted(() => ({
  nextId: 100,
  rules: [] as Rule[],
  memories: [] as Memory[],
  todos: [] as { id: number; text: string; userId: number; shareGroupId: string | null; dueDate: Date | null; priority: boolean }[],
  extras: [] as { id: number; familyGroupId: number }[],
  members: [3, 4, 5],
  events: [] as Record<string, unknown>[],
  todoDeleteMany: vi.fn(),
  extraDeleteMany: vi.fn(),
  createRuleError: null as Error | null,
}));

vi.mock("@/lib/realtime", () => ({ publishDomainEvent: () => {} }));

vi.mock("@/lib/prisma", () => {
  const todo = {
    create: async ({ data }: { data: Omit<(typeof store.todos)[number], "id"> }) => {
      const row = { id: store.nextId++, ...data };
      store.todos.push(row);
      return row;
    },
    deleteMany: async (args: { where: { id: { in: number[] } } }) => {
      store.todoDeleteMany(args);
      store.todos = store.todos.filter((t) => !args.where.id.in.includes(t.id));
      return { count: 1 };
    },
  };
  return {
    prisma: {
      todo,
      $transaction: async (arg: unknown) => (Array.isArray(arg) ? Promise.all(arg) : (arg as (tx: unknown) => unknown)({ todo })),
      familyMember: {
        count: async ({ where }: { where: { id: { in: number[] } } }) =>
          where.id.in.filter((id) => store.members.includes(id)).length,
        findMany: async ({ where }: { where: { id: { in: number[] } } }) =>
          where.id.in.filter((id) => store.members.includes(id)).map((id) => ({ id })),
      },
      packingRule: {
        findFirst: async ({ where }: { where: { id: number; familyGroupId: number } }) =>
          store.rules.find((r) => r.id === where.id && r.familyGroupId === where.familyGroupId) ?? null,
      },
      assistantMemory: {
        findFirst: async ({ where }: { where: { id: number; familyGroupId: number } }) =>
          store.memories.find((m) => m.id === where.id && m.familyGroupId === where.familyGroupId) ?? null,
      },
      packingExtra: {
        deleteMany: async (args: { where: { id: { in: number[] } } }) => {
          store.extraDeleteMany(args);
          store.extras = store.extras.filter((e) => !args.where.id.in.includes(e.id));
          return { count: 1 };
        },
      },
      calendarEvent: {
        create: async ({ data }: { data: Record<string, unknown> }) => {
          store.events.push(data);
          return { id: store.nextId++ };
        },
      },
    },
  };
});

vi.mock("@/lib/packing", () => {
  type Input = {
    name: string;
    trigger: "EVENT" | "WEEKDAYS";
    matchKeywords: string[];
    daysOfWeek: number[];
    activeDuringHoliday: boolean;
    reminderLeadMinutes: number | null;
    active: boolean;
    memberIds: number[];
    items: { text: string; kind: string }[];
  };
  const fields = (input: Input) => ({
    name: input.name,
    trigger: input.trigger,
    matchKeywords: input.matchKeywords,
    daysOfWeek: input.daysOfWeek,
    activeDuringHoliday: input.activeDuringHoliday,
    reminderLeadMinutes: input.reminderLeadMinutes,
    active: input.active,
    items: input.items.map((i, order) => ({ ...i, order })),
    members: input.memberIds.map((familyMemberId) => ({ familyMemberId })),
  });
  return {
    createPackingRule: async (ctx: { familyGroupId: number }, input: Input, opts: { source?: "MANUAL" | "ASSISTANT" } = {}) => {
      if (store.createRuleError) throw store.createRuleError;
      const rule = { id: store.nextId++, familyGroupId: ctx.familyGroupId, source: opts.source ?? "MANUAL", ...fields(input) };
      store.rules.push(rule);
      return { id: rule.id };
    },
    updatePackingRule: async (_ctx: unknown, id: number, input: Input) => {
      const rule = store.rules.find((r) => r.id === id)!;
      Object.assign(rule, fields(input));
      return { id };
    },
    deletePackingRule: async (_ctx: unknown, id: number) => {
      store.rules = store.rules.filter((r) => r.id !== id);
    },
    createPackingExtras: async (
      ctx: { familyGroupId: number },
      input: { familyMemberIds: number[]; items: unknown[] },
      opts: { source?: string }
    ) => {
      expect(opts.source).toBe("ASSISTANT");
      return input.familyMemberIds.flatMap(() =>
        input.items.map(() => {
          const row = { id: store.nextId++, familyGroupId: ctx.familyGroupId };
          store.extras.push(row);
          return row;
        })
      );
    },
  };
});

vi.mock("@/lib/assistantMemory", () => ({
  createMemory: async (
    ctx: { familyGroupId: number },
    input: { text: string; category: string; familyMemberId: number | null },
    opts: { source?: string } = {}
  ) => {
    const row = { id: store.nextId++, familyGroupId: ctx.familyGroupId, ...input, source: opts.source ?? "MANUAL" };
    store.memories.push(row);
    return row;
  },
  deleteMemory: async (_ctx: unknown, id: number) => {
    store.memories = store.memories.filter((m) => m.id !== id);
  },
}));

import { ApiError } from "@/lib/api-errors";
import { DESTRUCTIVE_OPS, executeOp, opSchema, UserFacingError, type Op } from "@/lib/assistant/ops";
import { needsConfirmation } from "@/lib/assistant/confirm";

const ctx = { user: { id: "u1", email: "a@example.com", name: "Alex" }, familyGroupId: 1 };

/** Executes an op and checks its inverse would survive being stored and read back. */
async function run(op: Op) {
  const outcome = await executeOp(ctx, opSchema.parse(op));
  expect(z.array(opSchema).parse(outcome.inverse)).toEqual(outcome.inverse);
  return outcome;
}

async function undo(inverse: Op[]) {
  for (const op of inverse) await run(op);
}

const swimming: Rule = {
  id: 3,
  familyGroupId: 1,
  name: "Swimming",
  trigger: "EVENT",
  matchKeywords: ["Swimming"],
  daysOfWeek: [],
  activeDuringHoliday: false,
  reminderLeadMinutes: 600,
  active: true,
  source: "MANUAL",
  items: [
    { text: "Towel", kind: "BRING", order: 0 },
    { text: "Swim kit under uniform", kind: "WEAR", order: 1 },
  ],
  members: [{ familyMemberId: 3 }],
};

const ruleShape = (r: Rule) => ({
  name: r.name,
  trigger: r.trigger,
  matchKeywords: r.matchKeywords,
  items: r.items.map(({ text, kind }) => ({ text, kind })),
  members: r.members,
  reminderLeadMinutes: r.reminderLeadMinutes,
});

beforeEach(() => {
  store.rules = [structuredClone(swimming), { ...structuredClone(swimming), id: 99, familyGroupId: 2, name: "Ballet" }];
  store.memories = [
    { id: 12, familyGroupId: 1, text: "Sam is in Year 3", category: "PERSON", familyMemberId: 3, source: "MANUAL" },
  ];
  store.todos = [];
  store.extras = [];
  store.events = [];
  store.createRuleError = null;
  store.todoDeleteMany.mockClear();
  store.extraDeleteMany.mockClear();
});

describe("add_todo", () => {
  it("gives several members one shared group, and undo deletes every row, family-scoped", async () => {
    const outcome = await run({ type: "add_todo", text: "Return slip", memberIds: [4, 5], dueDate: "2026-12-21", priority: false });
    expect(store.todos).toHaveLength(2);
    const group = store.todos[0].shareGroupId;
    expect(group).toMatch(/^[0-9a-f-]{36}$/);
    expect(store.todos[1].shareGroupId).toBe(group);
    expect(store.todos[0].dueDate).toEqual(new Date("2026-12-21T00:00:00.000Z"));

    await undo(outcome.inverse);
    expect(store.todos).toEqual([]);
    expect(store.todoDeleteMany).toHaveBeenCalledWith({
      where: { id: { in: outcome.result.todoIds }, familyMember: { familyGroupId: 1 } },
    });
  });

  it("a single member gets no share group; members outside the family are refused", async () => {
    await run({ type: "add_todo", text: "X", memberIds: [5], dueDate: null, priority: true });
    expect(store.todos[0].shareGroupId).toBeNull();
    await expect(executeOp(ctx, { type: "add_todo", text: "X", memberIds: [77], dueDate: null, priority: false })).rejects.toBeInstanceOf(
      UserFacingError
    );
  });
});

describe("packing rules", () => {
  const rule = {
    name: "Football",
    trigger: "EVENT" as const,
    matchKeywords: ["Football"],
    daysOfWeek: [],
    memberIds: [3],
    items: [{ text: "Shin pads", kind: "BRING" as const }],
    activeDuringHoliday: false,
    reminderLeadMinutes: null,
    active: true,
  };

  it("create -> undo deletes it (and undoing after a hand delete is fine)", async () => {
    const outcome = await run({ type: "create_packing_rule", rule });
    expect(store.rules.find((r) => r.name === "Football")).toMatchObject({ source: "ASSISTANT" });
    expect(outcome.inverse).toEqual([{ type: "delete_packing_rule", ruleId: outcome.result.ruleId, missingOk: true }]);
    await undo(outcome.inverse);
    expect(store.rules.some((r) => r.name === "Football")).toBe(false);
    await expect(run(outcome.inverse[0])).resolves.toMatchObject({ inverse: [] });
  });

  it("replace -> undo restores the previous snapshot exactly", async () => {
    const before = ruleShape(store.rules[0]);
    const outcome = await run({
      type: "replace_packing_rule",
      ruleId: 3,
      rule: { ...rule, name: "Swimming", matchKeywords: ["Swimming"], items: [{ text: "Wet bag", kind: "BRING" }] },
    });
    expect(store.rules[0].items.map((i) => i.text)).toEqual(["Wet bag"]);
    await undo(outcome.inverse);
    expect(ruleShape(store.rules[0])).toEqual(before);
  });

  it("delete -> undo recreates it with the same name, items and members", async () => {
    const before = ruleShape(store.rules[0]);
    const outcome = await run({ type: "delete_packing_rule", ruleId: 3 });
    expect(store.rules.some((r) => r.id === 3)).toBe(false);
    await undo(outcome.inverse);
    const restored = store.rules.find((r) => r.name === "Swimming")!;
    expect(ruleShape(restored)).toEqual(before);
    expect(restored.source).toBe("MANUAL");
  });

  it("restore drops members who have left the family", async () => {
    store.rules[0].members = [{ familyMemberId: 3 }, { familyMemberId: 42 }];
    const outcome = await run({ type: "delete_packing_rule", ruleId: 3 });
    await undo(outcome.inverse);
    expect(store.rules.find((r) => r.name === "Swimming")!.members).toEqual([{ familyMemberId: 3 }]);
  });

  it("never touches another family's rule", async () => {
    await expect(executeOp(ctx, { type: "delete_packing_rule", ruleId: 99 })).rejects.toThrow("couldn't find that packing rule");
    await expect(executeOp(ctx, { type: "replace_packing_rule", ruleId: 99, rule })).rejects.toBeInstanceOf(UserFacingError);
    expect(store.rules.find((r) => r.id === 99)!.name).toBe("Ballet");
  });

  it("turns a domain ApiError into a message for the parent", async () => {
    store.createRuleError = new ApiError(409, "a packing rule with that name already exists");
    await expect(executeOp(ctx, { type: "create_packing_rule", rule })).rejects.toThrow(
      "There's already a packing rule called Football."
    );
  });
});

describe("packing extras and memories", () => {
  it("add_packing_extras -> undo deletes exactly those rows, family-scoped", async () => {
    const outcome = await run({
      type: "add_packing_extras",
      date: "2026-12-18",
      memberIds: [3, 4],
      items: [{ text: "£1", kind: "BRING" }],
      eventId: null,
    });
    expect(store.extras).toHaveLength(2);
    await undo(outcome.inverse);
    expect(store.extras).toEqual([]);
    expect(store.extraDeleteMany).toHaveBeenCalledWith({
      where: { id: { in: outcome.result.extraIds }, familyGroupId: 1 },
    });
  });

  it("add_memory -> undo deletes it, tolerating a hand delete", async () => {
    const outcome = await run({ type: "add_memory", text: "Olive oil", category: "PANTRY", memberId: null });
    expect(store.memories.find((m) => m.text === "Olive oil")).toMatchObject({ source: "ASSISTANT" });
    await undo(outcome.inverse);
    expect(store.memories.some((m) => m.text === "Olive oil")).toBe(false);
    await expect(run(outcome.inverse[0])).resolves.toMatchObject({ inverse: [] });
  });

  it("delete_memory (forget) -> undo restores the snapshot; a missing memory is an error", async () => {
    const outcome = await run({ type: "delete_memory", memoryId: 12 });
    expect(store.memories).toEqual([]);
    await undo(outcome.inverse);
    expect(store.memories).toEqual([
      expect.objectContaining({ text: "Sam is in Year 3", category: "PERSON", familyMemberId: 3, source: "MANUAL" }),
    ]);
    await expect(executeOp(ctx, { type: "delete_memory", memoryId: 12 })).rejects.toThrow("couldn't find that household fact");
  });
});

describe("add_event and confirmation", () => {
  it("stores the rrule and notes; pending actions saved before they existed still validate", async () => {
    await run({
      type: "add_event",
      title: "Swimming",
      startAt: "2027-01-06T00:00:00.000Z",
      endAt: "2027-01-07T00:00:00.000Z",
      allDay: true,
      participantIds: [3],
      location: null,
      rrule: "FREQ=WEEKLY;BYDAY=WE",
      notes: "Bring a towel",
    });
    expect(store.events[0]).toMatchObject({ rrule: "FREQ=WEEKLY;BYDAY=WE", notes: "Bring a towel", createdByUserId: "u1" });
    const legacy = { type: "add_event", title: "X", startAt: "2027-01-06T00:00:00.000Z", endAt: "2027-01-07T00:00:00.000Z", allDay: true, participantIds: [], location: null };
    expect(opSchema.safeParse(legacy).success).toBe(true);
  });

  it("treats replacing/deleting a rule and forgetting a fact as destructive", () => {
    expect(["replace_packing_rule", "delete_packing_rule", "delete_memory"].every((t) => DESTRUCTIVE_OPS.has(t as Op["type"]))).toBe(true);
    expect(needsConfirmation([{ type: "delete_memory", memoryId: 1 }], "destructive")).toBe(true);
    expect(
      needsConfirmation([{ type: "add_memory", text: "X", category: "GENERAL", memberId: null }], "destructive")
    ).toBe(false);
  });
});
