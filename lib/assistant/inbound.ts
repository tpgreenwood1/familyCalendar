import type { AllowedSender } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { sendButtons, sendText, type InboundMessage } from "@/lib/messaging";
import { logError, logEvent, maskWaId } from "@/lib/log";
import { contextForSender } from "@/lib/assistant/senders";
import { interpretMessage, loadAssistantContext, type ConversationTurn } from "@/lib/assistant/interpret";
import { MUTATING_TOOLS, type ToolCall } from "@/lib/assistant/tools";
import { resolveToolCall, type Proposal } from "@/lib/assistant/resolve";
import { UserFacingError } from "@/lib/assistant/ops";
import { checkRateLimit } from "@/lib/assistant/rateLimit";
import { actorFromSender, maxChangesPerMessage, type AssistantActor } from "@/lib/assistant/actor";
import { ambiguousTargetsQuestion } from "@/lib/assistant/ambiguity";
import {
  claimUndo,
  confirmationText,
  createPendingAction,
  executeBatch,
  findUndoTarget,
  needsConfirmation,
  releaseUndo,
  settlePendingAction,
  type PendingPayload,
} from "@/lib/assistant/confirm";

/**
 * Processes one deduped, allowlisted inbound message, after the webhook has already
 * returned 200 (docs/ASSISTANT.md §2). Order: Yes/No (button or typed) -> "undo" -> LLM.
 */

const HISTORY_WINDOW_MS = 30 * 60 * 1000;
const GENERIC_ERROR = "Sorry, I couldn't do that.";
const HELP_TEXT = (name: string) =>
  [
    `Hi ${name}! Tell me about plans and I'll put them on the family calendar, e.g.:`,
    "• dentist next Tuesday 3pm for Sam",
    "• move football to 5pm Saturday",
    "• swimming cancelled this week",
    "• out of milk",
    "• gift idea for grandad: bike gloves",
    "• what's on tomorrow?",
    "I'll always check with you before changing anything. Send \"undo\" to reverse the last change.",
  ].join("\n");

const YES = /^(yes|y|yep|yeah|yes please|ok|okay|confirm)[.!👍 ]*$/i;
const NO = /^(no|n|nope|no thanks|cancel)[.! ]*$/i;
const UNDO = /^undo[.! ]*$/i;
const BUTTON = /^(confirm|cancel):([0-9a-f-]{36})$/i;

export function classifyText(text: string): "yes" | "no" | "undo" | "other" {
  const t = text.trim();
  if (YES.test(t)) return "yes";
  if (NO.test(t)) return "no";
  if (UNDO.test(t)) return "undo";
  return "other";
}

export async function handleInbound(sender: AllowedSender, message: InboundMessage): Promise<void> {
  const actor = actorFromSender(sender);
  const reply = (text: string) => sendText(actor.key, text);
  try {
    const rate = await checkRateLimit(actor.key);
    if (rate !== "ok") {
      logEvent("assistant.rate_limited", { from: maskWaId(actor.key) });
      if (rate === "limited_notify") {
        await reply("You're sending messages faster than I can keep up. Please wait a few minutes and try again.");
      }
      return;
    }

    const button = message.buttonId?.match(BUTTON);
    if (button) {
      return await settleAndRun(actor, button[1].toLowerCase() === "confirm" ? "yes" : "no", button[2]);
    }

    const text = message.text?.trim();
    if (!text) {
      await reply("I can only read text messages for now.");
      return;
    }

    // Telegram's Start button sends "/start"; answer bot commands without an LLM call.
    if (/^\/(start|help)\b/i.test(text)) {
      await reply(HELP_TEXT(actor.name));
      return;
    }

    const kind = classifyText(text);
    if (kind === "yes" || kind === "no") return await settleAndRun(actor, kind);
    if (kind === "undo") return await proposeUndo(actor);
    await interpretAndPropose(actor, message.id, text);
  } catch (error) {
    if (error instanceof UserFacingError) {
      await reply(error.message);
      return;
    }
    logError("assistant.inbound_failed", error, { from: maskWaId(actor.key) });
    await reply(GENERIC_ERROR).catch(() => {});
  }
}

async function sendConfirmation(actor: AssistantActor, payload: PendingPayload, text: string): Promise<void> {
  const id = await createPendingAction(actor, payload, text);
  await sendButtons(actor.key, text, [
    { id: `confirm:${id}`, title: "Yes" },
    { id: `cancel:${id}`, title: "No" },
  ]);
}

async function settleAndRun(actor: AssistantActor, decision: "yes" | "no", pendingId?: string): Promise<void> {
  const outcome = await settlePendingAction(actor, decision, pendingId);
  logEvent("assistant.pending_settled", { from: maskWaId(actor.key), status: outcome.status });

  switch (outcome.status) {
    case "none":
      await sendText(actor.key, "There's nothing waiting for a yes or no right now.");
      return;
    case "expired":
      await sendText(actor.key, "That request expired after 30 minutes. Please send it again.");
      return;
    case "already_handled":
      await sendText(actor.key, "That one's already been dealt with.");
      return;
    case "cancelled":
      await sendText(actor.key, "OK, I've left everything as it was.");
      return;
    case "confirmed":
      break;
  }

  const { payload } = outcome;
  const ctx = await contextForSender(actor);
  if (payload.kind === "undo") {
    if (!(await claimUndo(payload.batchId))) {
      await sendText(actor.key, "That's already been undone.");
      return;
    }
    try {
      await executeBatch(actor, ctx, payload.ops, payload.summaries, { isUndo: true });
    } catch (error) {
      await releaseUndo(payload.batchId);
      throw error;
    }
    await sendText(actor.key, "Undone ✅");
    return;
  }

  await executeBatch(actor, ctx, payload.ops, payload.summaries);
  await sendText(actor.key, `Done ✅\n${payload.summaries.join("\n")}`);
}

async function proposeUndo(actor: AssistantActor): Promise<void> {
  const target = await findUndoTarget(actor);
  if (!target || target.ops.length === 0) {
    await sendText(actor.key, "There's nothing recent for me to undo.");
    return;
  }
  const payload: PendingPayload = { kind: "undo", ...target };
  const description = target.summaries.join("; ");

  if (needsConfirmation(target.ops)) {
    await sendConfirmation(actor, payload, `Undo your last change (${description})?`);
    return;
  }
  if (!(await claimUndo(target.batchId))) return;
  try {
    await executeBatch(actor, await contextForSender(actor), target.ops, target.summaries, { isUndo: true });
  } catch (error) {
    await releaseUndo(target.batchId);
    throw error;
  }
  await sendText(actor.key, `Undone ✅ (${description})`);
}

/** The last half hour of this conversation, so a reply to a clarifying question has context. */
async function recentHistory(waId: string, currentMessageId: string): Promise<ConversationTurn[]> {
  const rows = await prisma.waMessage.findMany({
    where: {
      waId,
      id: { not: currentMessageId },
      createdAt: { gte: new Date(Date.now() - HISTORY_WINDOW_MS) },
    },
    orderBy: { createdAt: "desc" },
    take: 8,
  });
  return rows
    .reverse()
    .filter((r) => r.body && !r.body.startsWith("[template"))
    .map((r) => ({ role: r.direction === "in" ? "user" : "assistant", text: r.body! }));
}

function formatShoppingList(items: { name: string; category: string }[]): string {
  if (items.length === 0) return "The shopping list is empty.";
  const groceries = items.filter((i) => i.category === "GROCERIES").map((i) => `• ${i.name}`);
  const other = items.filter((i) => i.category !== "GROCERIES").map((i) => `• ${i.name}`);
  return [
    "🛒 Shopping list",
    ...groceries,
    ...(other.length ? ["", "Other:", ...other] : []),
  ].join("\n");
}

async function interpretAndPropose(actor: AssistantActor, messageId: string, text: string): Promise<void> {
  const reply = (t: string) => sendText(actor.key, t);
  const context = await loadAssistantContext(actor);
  const interpretation = await interpretMessage(context, await recentHistory(actor.key, messageId), text);

  if (interpretation.kind === "refused") {
    await reply("Sorry, I can't help with that.");
    return;
  }
  if (interpretation.kind === "invalid") {
    await reply("Sorry, I didn't quite follow. Could you say that another way?");
    return;
  }

  const { calls } = interpretation;
  logEvent("assistant.interpreted", { from: maskWaId(actor.key), tools: calls.map((c) => c.name).join(",") });

  // If the model is unsure about anything, ask; never act on part of an ambiguous message.
  const clarification = calls.find((c): c is Extract<ToolCall, { name: "ask_clarification" }> => c.name === "ask_clarification");
  if (clarification) {
    const options = clarification.input.options ?? [];
    await reply(
      options.length
        ? `${clarification.input.question}\n${options.map((o, i) => `${i + 1}. ${o}`).join("\n")}`
        : clarification.input.question
    );
    return;
  }

  const mutating = calls.filter((c) => MUTATING_TOOLS.has(c.name));
  if (mutating.length > maxChangesPerMessage(actor)) {
    await reply("That's a lot of changes at once. Please send them a few at a time.");
    return;
  }

  // Backstop for the prompt's "never guess between candidates": two different same-named
  // events in one message means ask, not act on both (lib/assistant/ambiguity.ts).
  const ambiguity = ambiguousTargetsQuestion(calls, context.events, context.timezone, text);
  if (ambiguity) {
    logEvent("assistant.ambiguous_targets", { from: maskWaId(actor.key) });
    await reply(ambiguity);
    return;
  }

  const messages: string[] = [];
  for (const call of calls) {
    if (call.name === "answer_question") messages.push(call.input.answer);
    if (call.name === "list_shopping") messages.push(formatShoppingList(context.shopping));
  }

  const proposals: Proposal[] = [];
  const env = {
    ctx: await contextForSender(actor),
    timezone: context.timezone,
    now: context.now,
    senderName: actor.name,
  };
  for (const call of mutating) {
    const resolution = await resolveToolCall(env, call); // UserFacingError -> reply, no changes
    proposals.push(...resolution.proposals);
    messages.push(...resolution.notes);
  }

  if (proposals.length === 0) {
    await reply(messages.join("\n\n") || interpretation.text || "Sorry, I'm not sure what to do with that.");
    return;
  }

  const ops = proposals.map((p) => p.op);
  const summaries = proposals.map((p) => p.summary);
  if (messages.length) await reply(messages.join("\n\n"));

  if (needsConfirmation(ops)) {
    await sendConfirmation(actor, { kind: "ops", ops, summaries }, confirmationText(summaries));
    return;
  }
  await executeBatch(actor, env.ctx, ops, summaries);
  await reply(`Done ✅\n${summaries.join("\n")}\n(Reply "undo" to reverse.)`);
}
