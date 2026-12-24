import { randomUUID } from "node:crypto";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import type { FamilyContext } from "@/lib/authz";
import type { AssistantActor } from "@/lib/assistant/actor";
import { DESTRUCTIVE_OPS, executeOp, opSchema, UserFacingError, type Op } from "@/lib/assistant/ops";
import { logError, logEvent, maskWaId } from "@/lib/log";

/**
 * Pilot controls (docs/ASSISTANT.md §2-3): CONFIRM_MODE gating, pending Yes/No actions
 * that expire after 30 minutes, execution with an audit row per operation, and undo.
 */

export type ConfirmMode = "always" | "destructive" | "never";

export const PENDING_TTL_MS = 30 * 60 * 1000;
export const UNDO_LOOKBACK_MS = 24 * 60 * 60 * 1000;

export function confirmMode(): ConfirmMode {
  const mode = process.env.CONFIRM_MODE;
  return mode === "never" || mode === "destructive" ? mode : "always"; // fail safe
}

export function needsConfirmation(ops: Op[], mode: ConfirmMode = confirmMode()): boolean {
  if (mode === "always") return true;
  if (mode === "never") return false;
  return ops.some((op) => DESTRUCTIVE_OPS.has(op.type));
}

const pendingPayloadSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("ops"), ops: z.array(opSchema).min(1), summaries: z.array(z.string()) }),
  z.object({
    kind: z.literal("undo"),
    batchId: z.string(),
    ops: z.array(opSchema),
    summaries: z.array(z.string()),
  }),
]);
export type PendingPayload = z.infer<typeof pendingPayloadSchema>;

export function confirmationText(summaries: string[], prefix = ""): string {
  if (summaries.length === 1) return `${prefix}${summaries[0]}?`;
  return `${prefix}Shall I:\n${summaries.map((s) => `• ${s}`).join("\n")}`;
}

export async function createPendingAction(
  actor: AssistantActor,
  payload: PendingPayload,
  summary: string
): Promise<string> {
  const row = await prisma.pendingAction.create({
    data: {
      actorKey: actor.key,
      familyGroupId: actor.familyGroupId,
      summary,
      action: payload as unknown as Prisma.InputJsonValue,
      expiresAt: new Date(Date.now() + PENDING_TTL_MS),
    },
  });
  logEvent("assistant.pending_created", { from: maskWaId(actor.key), kind: payload.kind, ops: payload.ops.length });
  return row.id;
}

export type PendingResolution =
  | { status: "none" }
  | { status: "expired" }
  | { status: "already_handled" }
  | { status: "cancelled" }
  | { status: "confirmed"; payload: PendingPayload; summary: string };

/**
 * Settles a pending action: by id (button tap) or the actor's most recent one (typed
 * yes/no). The status flip is a conditional update, so a double-tapped Yes or a
 * re-delivered message can never execute the same action twice.
 */
export async function settlePendingAction(
  actor: AssistantActor,
  decision: "yes" | "no",
  pendingId?: string
): Promise<PendingResolution> {
  const row = pendingId
    ? await prisma.pendingAction.findFirst({ where: { id: pendingId, actorKey: actor.key } })
    : await prisma.pendingAction.findFirst({
        where: { actorKey: actor.key, status: "pending" },
        orderBy: { createdAt: "desc" },
      });
  if (!row) return { status: "none" };
  if (row.status !== "pending") return { status: "already_handled" };

  if (row.expiresAt.getTime() < Date.now()) {
    await prisma.pendingAction.updateMany({ where: { id: row.id, status: "pending" }, data: { status: "expired" } });
    return { status: "expired" };
  }

  const nextStatus = decision === "yes" ? "confirmed" : "cancelled";
  const claimed = await prisma.pendingAction.updateMany({
    where: { id: row.id, status: "pending" },
    data: { status: nextStatus },
  });
  if (claimed.count === 0) return { status: "already_handled" };
  if (decision === "no") return { status: "cancelled" };

  return { status: "confirmed", payload: pendingPayloadSchema.parse(row.action), summary: row.summary };
}

/**
 * Executes ops in order, writing one ActionAudit row each (with its inverse, for undo).
 * If any op fails, the ones already done are rolled back via their inverses, so a batch
 * is all-or-nothing from the parent's point of view. Returns the batch id (the web
 * assistant's undo handle).
 */
export async function executeBatch(
  actor: AssistantActor,
  ctx: FamilyContext,
  ops: Op[],
  summaries: string[],
  options: { isUndo?: boolean } = {}
): Promise<string> {
  const batchId = randomUUID();
  const done: { auditId: number; inverse: Op[] }[] = [];

  for (let index = 0; index < ops.length; index++) {
    const op = ops[index];
    try {
      const outcome = await executeOp(ctx, op);
      const audit = await prisma.actionAudit.create({
        data: {
          actorKey: actor.key,
          familyGroupId: actor.familyGroupId,
          batchId,
          tool: options.isUndo ? `undo:${op.type}` : op.type,
          args: op as unknown as Prisma.InputJsonValue,
          result: { ...outcome.result, summary: summaries[index] ?? null } as Prisma.InputJsonValue,
          // Undo operations aren't themselves undoable (no redo), so they store no inverse.
          inverse: options.isUndo ? Prisma.DbNull : (outcome.inverse as unknown as Prisma.InputJsonValue),
        },
      });
      done.push({ auditId: audit.id, inverse: outcome.inverse });
    } catch (error) {
      logError("assistant.execute_failed", error, { from: maskWaId(actor.key), op: op.type });
      await prisma.actionAudit
        .create({
          data: {
            actorKey: actor.key,
            familyGroupId: actor.familyGroupId,
            batchId,
            tool: op.type,
            args: op as unknown as Prisma.InputJsonValue,
            result: { error: error instanceof Error ? error.message : String(error) },
          },
        })
        .catch(() => {});
      await rollback(ctx, done);
      if (error instanceof UserFacingError) {
        throw new UserFacingError(`${error.message} Nothing was changed.`);
      }
      throw new UserFacingError("I couldn't do that, so nothing was changed.");
    }
  }
  logEvent("assistant.executed", { from: maskWaId(actor.key), ops: ops.length, undo: !!options.isUndo });
  return batchId;
}

async function rollback(ctx: FamilyContext, done: { auditId: number; inverse: Op[] }[]): Promise<void> {
  for (const step of [...done].reverse()) {
    try {
      for (const op of step.inverse) await executeOp(ctx, op);
      await prisma.actionAudit.update({ where: { id: step.auditId }, data: { undoneAt: new Date() } });
    } catch (error) {
      logError("assistant.rollback_failed", error, { auditId: step.auditId });
    }
  }
}

/** The actor's most recent executed, not-yet-undone batch, as the ops that reverse it. */
export async function findUndoTarget(
  actor: AssistantActor
): Promise<{ batchId: string; ops: Op[]; summaries: string[] } | null> {
  const latest = await prisma.actionAudit.findFirst({
    where: {
      actorKey: actor.key,
      batchId: { not: null },
      undoneAt: null,
      inverse: { not: Prisma.DbNull },
      NOT: { tool: { startsWith: "undo:" } },
      at: { gte: new Date(Date.now() - UNDO_LOOKBACK_MS) },
    },
    orderBy: { at: "desc" },
  });
  if (!latest?.batchId) return null;
  return undoOpsForBatch(latest.batchId);
}

async function undoOpsForBatch(batchId: string): Promise<{ batchId: string; ops: Op[]; summaries: string[] }> {
  const rows = await prisma.actionAudit.findMany({
    where: { batchId, undoneAt: null, inverse: { not: Prisma.DbNull } },
    orderBy: { id: "asc" },
  });
  const ops = [...rows].reverse().flatMap((row) => z.array(opSchema).parse(row.inverse));
  const summaries = rows.map((row) => {
    const summary = (row.result as { summary?: unknown } | null)?.summary;
    return typeof summary === "string" ? summary : row.tool;
  });
  return { batchId, ops, summaries };
}

/**
 * A specific batch's inverse ops (web Undo button), under the same rules as findUndoTarget:
 * only the actor's own batch in their own family, executed within the last 24 hours, not
 * already undone and not itself an undo. Null otherwise.
 */
export async function findUndoBatch(
  actor: AssistantActor,
  batchId: string
): Promise<{ batchId: string; ops: Op[]; summaries: string[] } | null> {
  const row = await prisma.actionAudit.findFirst({
    where: {
      batchId,
      actorKey: actor.key,
      familyGroupId: actor.familyGroupId,
      undoneAt: null,
      inverse: { not: Prisma.DbNull },
      NOT: { tool: { startsWith: "undo:" } },
      at: { gte: new Date(Date.now() - UNDO_LOOKBACK_MS) },
    },
    select: { id: true },
  });
  if (!row) return null;
  const target = await undoOpsForBatch(batchId);
  return target.ops.length ? target : null;
}

/** Marks a batch undone before its inverse runs; false if someone already undid it. */
export async function claimUndo(batchId: string): Promise<boolean> {
  const result = await prisma.actionAudit.updateMany({
    where: { batchId, undoneAt: null },
    data: { undoneAt: new Date() },
  });
  return result.count > 0;
}

export async function releaseUndo(batchId: string): Promise<void> {
  await prisma.actionAudit.updateMany({ where: { batchId }, data: { undoneAt: null } });
}
