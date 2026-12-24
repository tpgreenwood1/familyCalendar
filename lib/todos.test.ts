import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  existing: null as Record<string, unknown> | null,
  update: vi.fn(),
  updateMany: vi.fn(),
  create: vi.fn(),
  delete: vi.fn(),
  deleteMany: vi.fn(),
}));

vi.mock("@/lib/prisma", () => {
  const todo = {
    findFirst: async () => db.existing,
    update: (args: unknown) => {
      db.update(args);
      return { ...db.existing, id: 1 };
    },
    updateMany: (args: unknown) => db.updateMany(args),
    create: (args: unknown) => {
      db.create(args);
      return { id: 9 };
    },
    delete: (args: unknown) => db.delete(args),
    deleteMany: (args: unknown) => db.deleteMany(args),
  };
  return {
    prisma: {
      todo,
      familyMember: { findFirst: async () => ({ id: 2 }) },
      $transaction: async (fn: (tx: unknown) => unknown) => fn({ todo }),
    },
  };
});
vi.mock("@/lib/realtime", () => ({ publishDomainEvent: () => {} }));

import { createTodo, deleteTodo, updateTodo } from "@/lib/todos";

const ctx = { user: { id: "u1", email: "a@example.com", name: "A" }, familyGroupId: 7 };

beforeEach(() => {
  db.existing = null;
  for (const fn of [db.update, db.updateMany, db.create, db.delete, db.deleteMany]) fn.mockClear();
});

describe("updateTodo: shared to-dos (docs/ASSISTANT_WEB.md §5.4)", () => {
  it("completing one row completes its whole share group, family-scoped, in one updateMany", async () => {
    db.existing = { id: 1, shareGroupId: "g1" };
    await updateTodo(ctx, 1, { completed: true });
    expect(db.updateMany).toHaveBeenCalledTimes(1);
    expect(db.updateMany).toHaveBeenCalledWith({
      where: { shareGroupId: "g1", familyMember: { familyGroupId: 7 } },
      data: { completed: true },
    });
  });

  it("doesn't touch the group for other edits, or for unshared to-dos", async () => {
    db.existing = { id: 1, shareGroupId: "g1" };
    await updateTodo(ctx, 1, { text: "Return slip", dueDate: "2026-12-15" });
    db.existing = { id: 1, shareGroupId: null };
    await updateTodo(ctx, 1, { completed: true });
    expect(db.updateMany).not.toHaveBeenCalled();
    expect(db.update).toHaveBeenNthCalledWith(1, {
      where: { id: 1 },
      data: { text: "Return slip", completed: undefined, priority: undefined, dueDate: new Date("2026-12-15T00:00:00.000Z") },
    });
  });

  it("clears the due date with null", async () => {
    db.existing = { id: 1, shareGroupId: null };
    await updateTodo(ctx, 1, { dueDate: null });
    expect(db.update.mock.calls[0][0]).toMatchObject({ data: { dueDate: null } });
  });

  it("404s for a to-do outside the family", async () => {
    await expect(updateTodo(ctx, 1, { completed: true })).rejects.toThrow("not found");
  });
});

describe("createTodo / deleteTodo", () => {
  it("stores the due date at UTC midnight", async () => {
    await createTodo(ctx, { text: "Pay trip", userId: 2, dueDate: "2026-12-15" });
    expect(db.create.mock.calls[0][0]).toMatchObject({
      data: { text: "Pay trip", userId: 2, priority: false, dueDate: new Date("2026-12-15T00:00:00.000Z") },
    });
  });

  it("deletes only the one row of a shared to-do", async () => {
    db.existing = { id: 1, shareGroupId: "g1" };
    await deleteTodo(ctx, 1);
    expect(db.delete).toHaveBeenCalledWith({ where: { id: 1 } });
    expect(db.deleteMany).not.toHaveBeenCalled();
  });
});
