import { NextResponse } from "next/server";
import { requireSession, requireCan } from "@/lib/authz";
import { todoUpdateSchema } from "@/lib/schemas";
import { ApiError, errorResponse } from "@/lib/api-errors";
import { deleteTodo, updateTodo } from "@/lib/todos";

/** Completing/un-completing a shared to-do updates every row in its share group (§5.4). */
export async function PATCH(
  request: Request,
  { params }: { params: { id: string } }
) {
  try {
    const ctx = await requireSession();
    requireCan(ctx, "todo.manage");

    const id = Number(params.id);
    if (Number.isNaN(id)) {
      throw new ApiError(400, "invalid id");
    }

    const input = todoUpdateSchema.parse(await request.json());
    const todo = await updateTodo(ctx, id, input);

    return NextResponse.json(todo);
  } catch (error) {
    return errorResponse(error);
  }
}

export async function DELETE(
  request: Request,
  { params }: { params: { id: string } }
) {
  try {
    const ctx = await requireSession();
    requireCan(ctx, "todo.manage");

    const id = Number(params.id);
    if (Number.isNaN(id)) {
      throw new ApiError(400, "invalid id");
    }

    await deleteTodo(ctx, id);

    return NextResponse.json({ success: true });
  } catch (error) {
    return errorResponse(error);
  }
}
