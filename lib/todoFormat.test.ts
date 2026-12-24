import { describe, expect, it } from "vitest";
import {
  applyCompletion,
  dueDateFromInput,
  dueDateKey,
  formatDueDate,
  isOverdue,
  localToday,
  sortTodos,
} from "@/lib/todoFormat";

const todo = (id: number, opts: { priority?: boolean; due?: string | null; created?: string } = {}) => ({
  id,
  priority: opts.priority ?? false,
  dueDate: opts.due ? `${opts.due}T00:00:00.000Z` : null,
  createdAt: opts.created ?? `2026-12-01T10:00:0${id}.000Z`,
});

describe("sortTodos (docs/ASSISTANT_WEB.md §5.4)", () => {
  it("sorts priority, then due date with no date last, then created", () => {
    const sorted = sortTodos([
      todo(1),
      todo(2, { due: "2026-12-20" }),
      todo(3, { due: "2026-12-15" }),
      todo(4, { priority: true }),
      todo(5, { priority: true, due: "2026-12-30" }),
      todo(6, { created: "2026-11-01T00:00:00.000Z" }),
    ]);
    expect(sorted.map((t) => t.id)).toEqual([5, 4, 3, 2, 6, 1]);
  });

  it("accepts Date instances as well as ISO strings", () => {
    const a = { id: 1, priority: false, dueDate: new Date("2026-12-20T00:00:00Z"), createdAt: new Date() };
    const b = { id: 2, priority: false, dueDate: "2026-12-10T00:00:00.000Z", createdAt: new Date() };
    expect(sortTodos([a, b]).map((t) => t.id)).toEqual([2, 1]);
  });
});

describe("due dates", () => {
  it("round-trips a date-only value through UTC midnight", () => {
    expect(dueDateFromInput("2026-12-15")?.toISOString()).toBe("2026-12-15T00:00:00.000Z");
    expect(dueDateFromInput(null)).toBeNull();
    expect(dueDateFromInput(undefined)).toBeUndefined();
    expect(dueDateKey("2026-12-15T00:00:00.000Z")).toBe("2026-12-15");
    expect(dueDateKey(null)).toBeNull();
  });

  it('formats as "Mon 15 Dec", adding the year only when it differs', () => {
    expect(formatDueDate("2026-12-14T00:00:00.000Z", "2026-12-01")).toBe("Mon 14 Dec");
    expect(formatDueDate("2027-01-04T00:00:00.000Z", "2026-12-24")).toBe("Mon 4 Jan 2027");
  });

  it("is overdue only when not completed and due before today", () => {
    const due = "2026-12-15T00:00:00.000Z";
    expect(isOverdue({ completed: false, dueDate: due }, "2026-12-16")).toBe(true);
    expect(isOverdue({ completed: false, dueDate: due }, "2026-12-15")).toBe(false);
    expect(isOverdue({ completed: true, dueDate: due }, "2026-12-16")).toBe(false);
    expect(isOverdue({ completed: false, dueDate: null }, "2026-12-16")).toBe(false);
  });

  it("localToday uses local calendar fields", () => {
    expect(localToday(new Date(2026, 0, 5, 23, 30))).toBe("2026-01-05");
  });
});

describe("applyCompletion", () => {
  const rows = [
    { id: 1, completed: false, shareGroupId: "g1" },
    { id: 2, completed: false, shareGroupId: "g1" },
    { id: 3, completed: false, shareGroupId: null },
    { id: 4, completed: false, shareGroupId: null },
  ];

  it("flips every row in a shared to-do's group", () => {
    expect(applyCompletion(rows, 2, true).map((r) => r.completed)).toEqual([true, true, false, false]);
  });

  it("flips only the row itself when it isn't shared", () => {
    expect(applyCompletion(rows, 3, true).map((r) => r.completed)).toEqual([false, false, true, false]);
  });
});
