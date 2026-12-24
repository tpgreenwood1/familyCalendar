import { NextResponse } from "next/server";
import { requireSession, requireCan } from "@/lib/authz";
import { packingRuleSchema } from "@/lib/schemas";
import { errorResponse } from "@/lib/api-errors";
import { createPackingRule, listPackingRules } from "@/lib/packing";

export async function GET() {
  try {
    const ctx = await requireSession();
    const rules = await listPackingRules(ctx);
    return NextResponse.json(rules);
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const ctx = await requireSession();
    requireCan(ctx, "packing.manage");

    const input = packingRuleSchema.parse(await request.json());
    const rule = await createPackingRule(ctx, input);

    return NextResponse.json(rule, { status: 201 });
  } catch (error) {
    return errorResponse(error);
  }
}
