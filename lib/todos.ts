import type { Todo } from "@prisma/client";
import type { z } from "zod";
import { prisma } from "@/lib/prisma";
import type { FamilyContext } from "@/lib/authz";
import { ApiError } from "@/lib/api-errors";
import { publishDomainEvent } from "@/lib/realtime";
import { dueDateFromInput, sortTodos } from "@/lib/todoFormat";
import type { todoCreateSchema, todoUpdateSchema } from "@/lib/schemas";

/**
 * To-dos (domain/service layer, pulled out of app/api/todos when Todo gained dueDate and
 * shareGroupId -- docs/ASSISTANT_WEB.md §5.4). A shared to-do is one row per parent with the
 * same shareGroupId: completing or un-completing any row updates the whole group; every other
 * edit, and delete, touches only that parent's row.
 */

type TodoCreateInput = z.infer<typeof todoCreateSchema>;
type TodoUpdateInput = z.infer<typeof todoUpdateSchema>;

/** The family's to-dos, sorted priority -> due date (nulls last) -> created. */
export async function listTodos(familyGroupId: number): Promise<Todo[]> {
  const todos = await prisma.todo.findMany({
    where: { familyMember: { familyGroupId } },
    orderBy: { createdAt: "asc" },
  });
  return sortTodos(todos);
}

export async function createTodo(ctx: FamilyContext, input: TodoCreateInput): Promise<Todo> {
  const owner = await prisma.familyMember.findFirst({
    where: { id: input.userId, familyGroupId: ctx.familyGroupId },
  });
  if (!owner) throw new ApiError(400, "userId is required");

  const todo = await prisma.todo.create({
    data: {
      text: input.text,
      userId: input.userId,
      priority: input.priority ?? false,
      dueDate: dueDateFromInput(input.dueDate) ?? null,
    },
  });
  publishDomainEvent({ type: "TODO_CREATED", familyGroupId: ctx.familyGroupId });
  return todo;
}

export async function updateTodo(ctx: FamilyContext, id: number, input: TodoUpdateInput): Promise<Todo> {
  const owned = await prisma.todo.findFirst({
    where: { id, familyMember: { familyGroupId: ctx.familyGroupId } },
  });
  if (!owned) throw new ApiError(404, "not found");

  const { text, completed, priority, dueDate } = input;
  const todo = await prisma.$transaction(async (tx) => {
    const updated = await tx.todo.update({
      where: { id },
      data: { text, completed, priority, dueDate: dueDateFromInput(dueDate) },
    });
    if (completed !== undefined && owned.shareGroupId) {
      // One updateMany for the whole share group, still family-scoped.
      await tx.todo.updateMany({
        where: {
          shareGroupId: owned.shareGroupId,
          familyMember: { familyGroupId: ctx.familyGroupId },
        },
        data: { completed },
      });
    }
    return updated;
  });

  publishDomainEvent({
    type: completed !== undefined ? "TODO_COMPLETED" : "TODO_UPDATED",
    familyGroupId: ctx.familyGroupId,
  });
  return todo;
}

/** Deletes only this row -- the other parent's copy of a shared to-do stays. */
export async function deleteTodo(ctx: FamilyContext, id: number): Promise<void> {
  const owned = await prisma.todo.findFirst({
    where: { id, familyMember: { familyGroupId: ctx.familyGroupId } },
  });
  if (!owned) throw new ApiError(404, "not found");
  await prisma.todo.delete({ where: { id } });
  publishDomainEvent({ type: "TODO_DELETED", familyGroupId: ctx.familyGroupId });
}
