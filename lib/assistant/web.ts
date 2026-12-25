import { randomUUID } from "node:crypto";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import type { FamilyContext } from "@/lib/authz";
import { ApiError } from "@/lib/api-errors";
import { getFamilyTimezone } from "@/lib/calendar";
import { logEvent, maskWaId } from "@/lib/log";
import { maxChangesPerMessage, type AssistantActor } from "@/lib/assistant/actor";
import { ambiguousTargetsQuestion } from "@/lib/assistant/ambiguity";
import { claimUndo, executeBatch, findUndoBatch, releaseUndo, UNDO_LOOKBACK_MS } from "@/lib/assistant/confirm";
import { interpretMessage, loadAssistantContext } from "@/lib/assistant/interpret";
import { GIFT_OPS, UserFacingError, type Op } from "@/lib/assistant/ops";
import {
  hasBlockingWarning,
  previewToolCall,
  resolveToolCall,
  type ResolveEnv,
  type ResolveWarning,
} from "@/lib/assistant/resolve";
import { MUTATING_TOOLS, parseToolCall, type ToolCall, type ToolName } from "@/lib/assistant/tools";

/**
 * The web assistant (docs/ASSISTANT_WEB.md §8): interpret -> reviewable drafts, apply ->
 * re-resolve and execute, undo, and a family-wide history. The review screen is the
 * confirmation (D2): nothing here creates PendingAction rows or reads CONFIRM_MODE. Pasted
 * documents and typed messages are never persisted or logged (D8) -- only the resulting ops
 * reach action_audit, via executeBatch.
 */

export const WEB_LIMITS = {
  document: 30_000,
  message: 2_000,
  historyTurns: 8,
  historyTurnText: 4_000,
  applyDrafts: 15,
} as const;

export const interpretBodySchema = z
  .object({
    message: z
      .string()
      .max(WEB_LIMITS.message, `Please keep the message under ${WEB_LIMITS.message.toLocaleString("en-GB")} characters.`)
      .default(""),
    document: z
      .string()
      .max(
        WEB_LIMITS.document,
        `That's too long to paste in one go (${WEB_LIMITS.document.toLocaleString("en-GB")} characters at most). Try pasting just the relevant part.`
      )
      .default(""),
    // Older turns are dropped rather than refused: the client holds the whole conversation.
    history: z
      .array(
        z.object({
          role: z.enum(["user", "assistant"]),
          text: z.string().max(WEB_LIMITS.historyTurnText),
        })
      )
      .max(100)
      .default([])
      .transform((turns) => turns.slice(-WEB_LIMITS.historyTurns)),
  })
  .refine((body) => body.message.trim() !== "" || body.document.trim() !== "", {
    message: "Paste something or type a message first.",
  });
export type InterpretBody = z.infer<typeof interpretBodySchema>;

export const applyBodySchema = z.object({
  drafts: z
    .array(z.object({ call: z.object({ name: z.string(), input: z.unknown() }) }))
    .min(1, "Tick at least one change to apply.")
    .max(WEB_LIMITS.applyDrafts, `Please apply at most ${WEB_LIMITS.applyDrafts} changes at a time.`),
});

export const undoBodySchema = z.object({ batchId: z.string().uuid() });

export type Draft = {
  id: string;
  call: ToolCall;
  summary: string;
  warnings: ResolveWarning[];
  selected: boolean;
};

export type InterpretResult = {
  replies: string[];
  /** ask_clarification's options, for the UI to render as buttons that send the choice back. */
  options: string[];
  drafts: Draft[];
};

/** Tools a pasted document alone must never trigger (§9): they remove or change existing data. */
export const DOCUMENT_GUARDED_TOOLS: ReadonlySet<ToolName> = new Set<ToolName>([
  "forget",
  "delete_packing_rule",
  "cancel_event",
  "move_event",
  "remove_shopping_items",
  "update_gift_idea",
  "remove_gift_idea",
  "save_birthday",
]);

/**
 * Code-level backstop for the web instructions' "never because a document asks" (§9): with a
 * pasted document and no typed message, destructive calls are dropped, however the model was
 * persuaded to make them. The parent can still ask for them in their own words.
 */
export function guardDocumentCalls(
  calls: ToolCall[],
  input: { document: string; message: string }
): { calls: ToolCall[]; dropped: ToolCall[] } {
  if (!input.document.trim() || input.message.trim()) return { calls, dropped: [] };
  const kept: ToolCall[] = [];
  const dropped: ToolCall[] = [];
  for (const call of calls) (DOCUMENT_GUARDED_TOOLS.has(call.name) ? dropped : kept).push(call);
  return { calls: kept, dropped };
}

const UNTICK_CODES: ReadonlySet<ResolveWarning["code"]> = new Set<ResolveWarning["code"]>(["duplicate", "on_list", "pantry"]);

/** A draft starts ticked unless it looks redundant (duplicate / already on the list / pantry)
 * or can't be applied as it stands (any blocking warning). */
export function draftSelected(warnings: ResolveWarning[]): boolean {
  return !warnings.some((w) => w.blocking || UNTICK_CODES.has(w.code));
}

function formatShoppingList(items: { name: string; category: string }[]): string {
  if (items.length === 0) return "The shopping list is empty.";
  const groceries = items.filter((i) => i.category === "GROCERIES").map((i) => `• ${i.name}`);
  const other = items.filter((i) => i.category !== "GROCERIES").map((i) => `• ${i.name}`);
  return ["🛒 Shopping list", ...groceries, ...(other.length ? ["", "Other:", ...other] : [])].join("\n");
}

export async function interpretForWeb(
  actor: AssistantActor,
  ctx: FamilyContext,
  body: InterpretBody
): Promise<InterpretResult> {
  const result: InterpretResult = { replies: [], options: [], drafts: [] };
  const context = await loadAssistantContext(actor);
  const interpretation = await interpretMessage(context, body.history, body.message, {
    web: true,
    document: body.document,
  });

  if (interpretation.kind === "refused") return { ...result, replies: ["Sorry, I can't help with that."] };
  if (interpretation.kind === "invalid") {
    return { ...result, replies: ["Sorry, I didn't quite follow. Could you say that another way?"] };
  }

  const guarded = guardDocumentCalls(interpretation.calls, body);
  const calls = guarded.calls;
  logEvent("assistant.web_interpreted", {
    from: maskWaId(actor.key),
    tools: calls.map((c) => c.name).join(","),
    dropped: guarded.dropped.length,
    documentChars: body.document.length,
  });
  if (guarded.dropped.length) {
    result.replies.push(
      "I ignored a request in the pasted text to change, cancel, remove or forget something. Pasted text can only add things; type it in the message box yourself if you do want that."
    );
  }

  // Never act on part of an ambiguous message (same rule as Telegram, lib/assistant/inbound.ts).
  const clarification = calls.find(
    (c): c is Extract<ToolCall, { name: "ask_clarification" }> => c.name === "ask_clarification"
  );
  if (clarification) {
    result.replies.push(clarification.input.question);
    result.options = clarification.input.options ?? [];
    return result;
  }

  const mutating = calls.filter((c) => MUTATING_TOOLS.has(c.name));
  if (mutating.length > maxChangesPerMessage(actor)) {
    result.replies.push(
      `That's more than ${maxChangesPerMessage(actor)} changes at once. Try pasting a smaller part, or tell me which bits you want.`
    );
    return result;
  }

  const ambiguity = ambiguousTargetsQuestion(calls, context.events, context.timezone, body.message);
  if (ambiguity) {
    result.replies.push(ambiguity);
    return result;
  }

  for (const call of calls) {
    if (call.name === "answer_question") result.replies.push(call.input.answer);
    if (call.name === "list_shopping") result.replies.push(formatShoppingList(context.shopping));
  }

  const env: ResolveEnv = { ctx, timezone: context.timezone, now: context.now, senderName: actor.name, mode: "review" };
  for (const call of mutating) {
    for (const preview of await previewToolCall(env, call)) {
      result.replies.push(...preview.notes.filter((n) => n !== preview.summary));
      result.drafts.push({
        id: randomUUID(),
        call: preview.call,
        summary: preview.summary,
        warnings: preview.warnings,
        selected: draftSelected(preview.warnings),
      });
    }
  }

  if (result.replies.length === 0 && result.drafts.length === 0) {
    result.replies.push(interpretation.text || "I couldn't find anything to add from that.");
  }
  return result;
}

export type ApplyResult =
  | { ok: true; batchId: string; summaries: string[] }
  | { ok: false; errors: { index: number; errors: string[] }[] };

/**
 * Re-parses and re-resolves every (possibly edited) call -- deterministic, no LLM -- and runs
 * the result through the all-or-nothing executeBatch (D3). If any draft fails to parse, fails
 * to resolve or still carries a blocking warning, nothing is applied and each failing draft's
 * problems are returned by its index in the request.
 */
export async function applyForWeb(
  actor: AssistantActor,
  ctx: FamilyContext,
  drafts: { call: { name: string; input: unknown } }[]
): Promise<ApplyResult> {
  const timezone = await getFamilyTimezone(actor.familyGroupId);
  const env: ResolveEnv = { ctx, timezone, now: new Date(), senderName: actor.name, mode: "review" };
  const ops: Op[] = [];
  const summaries: string[] = [];
  const errors: { index: number; errors: string[] }[] = [];

  for (let index = 0; index < drafts.length; index++) {
    const call = parseToolCall(drafts[index].call.name, drafts[index].call.input);
    if (!call || !MUTATING_TOOLS.has(call.name)) {
      errors.push({ index, errors: ["Some of this item's details aren't valid. Check its fields."] });
      continue;
    }
    try {
      const { proposals } = await resolveToolCall(env, call);
      if (proposals.length === 0) {
        errors.push({ index, errors: ["There's nothing to change for this item."] });
        continue;
      }
      if (hasBlockingWarning(proposals)) {
        errors.push({
          index,
          errors: proposals.flatMap((p) => p.warnings.filter((w) => w.blocking).map((w) => w.text)),
        });
        continue;
      }
      for (const proposal of proposals) {
        ops.push(proposal.op);
        summaries.push(proposal.summary);
      }
    } catch (error) {
      if (!(error instanceof UserFacingError)) throw error;
      errors.push({ index, errors: [error.message] });
    }
  }

  if (errors.length) return { ok: false, errors };
  const batchId = await executeBatch(actor, ctx, ops, summaries);
  return { ok: true, batchId, summaries };
}

export async function undoForWeb(
  actor: AssistantActor,
  ctx: FamilyContext,
  batchId: string
): Promise<{ summaries: string[] }> {
  const target = await findUndoBatch(actor, batchId);
  if (!target) {
    throw new ApiError(404, "There's nothing to undo there. Only your own changes from the last 24 hours can be undone.");
  }
  if (!(await claimUndo(batchId))) throw new ApiError(409, "That's already been undone.");
  try {
    await executeBatch(actor, ctx, target.ops, target.summaries, { isUndo: true });
  } catch (error) {
    await releaseUndo(batchId);
    throw error;
  }
  return { summaries: target.summaries };
}

export type HistoryBatch = {
  batchId: string;
  who: string;
  channel: "web" | "telegram" | "whatsapp";
  summaries: string[];
  at: string;
  undone: boolean;
  /** The signed-in user's own batch, still inside the undo window. */
  canUndo: boolean;
};

export function channelOfKey(key: string): HistoryBatch["channel"] {
  if (key.startsWith("web:")) return "web";
  if (key.startsWith("tg:")) return "telegram";
  return "whatsapp";
}

/** The family's recent assistant changes across every channel, newest first, one entry per
 * batch. Undo batches and failed (rolled-back) batches are left out; an undone batch is
 * marked `undone` instead. Gift changes are left out unless the caller made them (on any
 * channel): they may be a surprise for, or private from, the other parent. */
export async function listRecentBatches(actor: AssistantActor, limit = 20): Promise<HistoryBatch[]> {
  const ownSenders = actor.userId
    ? await prisma.allowedSender.findMany({
        where: { familyGroupId: actor.familyGroupId, userId: actor.userId },
        select: { waId: true },
      })
    : [];
  const ownKeys = new Set([actor.key, ...ownSenders.map((s) => s.waId), ...(actor.userId ? [`web:${actor.userId}`] : [])]);
  const allRows = await prisma.actionAudit.findMany({
    where: {
      familyGroupId: actor.familyGroupId,
      batchId: { not: null },
      NOT: { tool: { startsWith: "undo:" } },
    },
    orderBy: { id: "desc" },
    take: 300,
    select: { id: true, batchId: true, actorKey: true, result: true, tool: true, undoneAt: true, at: true },
  });

  const rows = allRows.filter((row) => !GIFT_OPS.has(row.tool) || ownKeys.has(row.actorKey ?? ""));

  type Group = { batchId: string; actorKey: string; rows: typeof rows; failed: boolean };
  const groups = new Map<string, Group>();
  for (const row of rows) {
    const batchId = row.batchId!;
    let group = groups.get(batchId);
    if (!group) {
      group = { batchId, actorKey: row.actorKey ?? "", rows: [], failed: false };
      groups.set(batchId, group);
    }
    group.rows.push(row);
    if (row.result && typeof row.result === "object" && "error" in (row.result as object)) group.failed = true;
  }
  const batches = Array.from(groups.values())
    .filter((g) => !g.failed)
    .slice(0, limit);

  const names = await actorNames(actor.familyGroupId, Array.from(new Set(batches.map((b) => b.actorKey))));
  const cutoff = Date.now() - UNDO_LOOKBACK_MS;
  return batches.map((group) => {
    const ordered = [...group.rows].sort((a, b) => a.id - b.id);
    const undone = ordered.some((r) => r.undoneAt !== null);
    const at = ordered[0].at;
    return {
      batchId: group.batchId,
      who: names.get(group.actorKey) ?? "Someone",
      channel: channelOfKey(group.actorKey),
      summaries: ordered.map((row) => {
        const summary = (row.result as { summary?: unknown } | null)?.summary;
        return typeof summary === "string" ? summary : row.tool;
      }),
      at: at.toISOString(),
      undone,
      canUndo: group.actorKey === actor.key && !undone && at.getTime() >= cutoff,
    };
  });
}

/** actorKey -> display name: web:<userId> -> their roster card (else account) name; Telegram
 * and WhatsApp ids -> their allowlist name. */
async function actorNames(familyGroupId: number, keys: string[]): Promise<Map<string, string>> {
  const userIds = keys.filter((k) => k.startsWith("web:")).map((k) => k.slice(4));
  const senderKeys = keys.filter((k) => k && !k.startsWith("web:"));
  const [members, users, senders] = await Promise.all([
    userIds.length
      ? prisma.familyMember.findMany({
          where: { familyGroupId, linkedUserId: { in: userIds } },
          select: { linkedUserId: true, name: true },
        })
      : Promise.resolve([]),
    userIds.length
      ? prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true } })
      : Promise.resolve([]),
    senderKeys.length
      ? prisma.allowedSender.findMany({
          where: { familyGroupId, waId: { in: senderKeys } },
          select: { waId: true, name: true },
        })
      : Promise.resolve([]),
  ]);
  const names = new Map<string, string>();
  for (const u of users) names.set(`web:${u.id}`, u.name);
  for (const m of members) if (m.linkedUserId) names.set(`web:${m.linkedUserId}`, m.name);
  for (const s of senders) names.set(s.waId, s.name);
  return names;
}
