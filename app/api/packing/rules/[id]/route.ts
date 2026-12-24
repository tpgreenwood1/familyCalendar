import { NextResponse } from "next/server";
import { requireSession, requireCan } from "@/lib/authz";
import { packingRuleSchema } from "@/lib/schemas";
import { ApiError, errorResponse } from "@/lib/api-errors";
import { deletePackingRule, updatePackingRule } from "@/lib/packing";

/** Full replace of the rule, its items and its members (docs/ASSISTANT_WEB.md §5.1). */
export async function PATCH(
  request: Request,
  { params }: { params: { id: string } }
) {
  try {
    const ctx = await requireSession();
    requireCan(ctx, "packing.manage");

    const id = Number(params.id);
    if (Number.isNaN(id)) {
      throw new ApiError(400, "invalid id");
    }

    const input = packingRuleSchema.parse(await request.json());
    const rule = await updatePackingRule(ctx, id, input);

    return NextResponse.json(rule);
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
    requireCan(ctx, "packing.manage");

    const id = Number(params.id);
    if (Number.isNaN(id)) {
      throw new ApiError(400, "invalid id");
    }

    await deletePackingRule(ctx, id);

    return NextResponse.json({ success: true });
  } catch (error) {
    return errorResponse(error);
  }
}
