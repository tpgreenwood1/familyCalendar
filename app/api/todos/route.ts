import { NextResponse } from "next/server";
import { requireSession, requireCan } from "@/lib/authz";
import { todoCreateSchema } from "@/lib/schemas";
import { errorResponse } from "@/lib/api-errors";
import { createTodo, listTodos } from "@/lib/todos";

export async function GET() {
  try {
    const ctx = await requireSession();
    const todos = await listTodos(ctx.familyGroupId);
    return NextResponse.json(todos);
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const ctx = await requireSession();
    requireCan(ctx, "todo.manage");

    const input = todoCreateSchema.parse(await request.json());
    const todo = await createTodo(ctx, input);

    return NextResponse.json(todo, { status: 201 });
  } catch (error) {
    return errorResponse(error);
  }
}
