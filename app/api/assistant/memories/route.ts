import { NextResponse } from "next/server";
import { requireSession, requireCan } from "@/lib/authz";
import { assistantMemoryCreateSchema } from "@/lib/schemas";
import { errorResponse } from "@/lib/api-errors";
import { createMemory, listMemories } from "@/lib/assistantMemory";

export async function GET() {
  try {
    const ctx = await requireSession();
    const memories = await listMemories(ctx);
    return NextResponse.json(memories);
  } catch (error) {
    return errorResponse(error);
  }
}

/** Manual memory from the /assistant/memory page (source MANUAL, docs/ASSISTANT_WEB.md D7). */
export async function POST(request: Request) {
  try {
    const ctx = await requireSession();
    requireCan(ctx, "assistantMemory.manage");

    const input = assistantMemoryCreateSchema.parse(await request.json());
    const memory = await createMemory(ctx, input, { source: "MANUAL" });

    return NextResponse.json(memory, { status: 201 });
  } catch (error) {
    return errorResponse(error);
  }
}
