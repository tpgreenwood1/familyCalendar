import { randomUUID } from "node:crypto";
import { z } from "zod";
import { DateTime } from "luxon";
import { prisma } from "@/lib/prisma";
import type { FamilyContext } from "@/lib/authz";
import { ApiError } from "@/lib/api-errors";
import { getFamilyTimezone } from "@/lib/calendar";
import { buildRRule, getRecurrenceUntil, parseRecurrencePreset } from "@/lib/recurrence";
import { getOrCreateShoppingList } from "@/lib/shopping";
import { publishDomainEvent } from "@/lib/realtime";
import { createPackingExtras, createPackingRule, deletePackingRule, updatePackingRule } from "@/lib/packing";
import { createMemory, deleteMemory } from "@/lib/assistantMemory";
import { dueDateFromInput } from "@/lib/todoFormat";
import { giftLink, packingRuleSchema } from "@/lib/schemas";
import {
  addGiftIdeas,
  deleteGiftIdea,
  findVisibleIdea,
  restoreGiftIdea,
  snapshotIdea,
  undoAddGiftIdeas,
  updateGiftIdea,
} from "@/lib/gifts";
import { createSpecialOccasion, updateSpecialOccasion } from "@/lib/specialOccasions";

/**
 * Concrete, fully-resolved operations (docs/ASSISTANT.md §2). A WhatsApp tool call is
 * resolved into these *before* the parent is asked to confirm (lib/assistant/resolve.ts),
 * stored as JSON on PendingAction, re-validated with `opSchema` when read back, and only
 * then executed. Executing an op returns its inverse ops, stored on ActionAudit for "undo".
 */

const iso = z.iso.datetime();
const category = z.enum(["GROCERIES", "OTHER"]);
const dateOnly = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const packingKind = z.enum(["BRING", "WEAR", "DO"]);
const memoryCategory = z.enum(["PERSON", "PLACE", "PANTRY", "PREFERENCE", "GENERAL"]);
const source = z.enum(["MANUAL", "ASSISTANT"]);

/**
 * A whole packing rule as plain data: what create/replace write and what delete/replace
 * snapshot for undo (rules are a full replace of items and members, docs/ASSISTANT_WEB.md
 * §5.1). Optional fields keep the rule's current/default value when omitted.
 */
export const packingRuleSnapshotSchema = z.object({
  name: z.string().min(1),
  trigger: z.enum(["EVENT", "WEEKDAYS"]),
  matchKeywords: z.array(z.string()),
  daysOfWeek: z.array(z.number().int().min(0).max(6)),
  memberIds: z.array(z.number().int()),
  items: z.array(z.object({ text: z.string().min(1), kind: packingKind })).min(1),
  activeDuringHoliday: z.boolean().optional(),
  reminderLeadMinutes: z.number().int().nullable().optional(),
  active: z.boolean().optional(),
  source: source.optional(),
});
export type PackingRuleSnapshot = z.infer<typeof packingRuleSnapshotSchema>;

const memorySnapshotSchema = z.object({
  text: z.string().min(1),
  category: memoryCategory,
  memberId: z.number().int().nullable(),
  source: source.optional(),
});

const giftOccasion = z.enum(["ANY", "CHRISTMAS", "BIRTHDAY"]);
const giftStatus = z.enum(["IDEA", "BOUGHT", "GIVEN"]);
const giftTarget = z.union([z.object({ memberId: z.number().int() }), z.object({ name: z.string().min(1) })]);
const giftDetails = {
  text: z.string().min(1),
  notes: z.string().nullable(),
  link: giftLink,
  price: z.string().nullable(),
};

export const opSchema = z.discriminatedUnion("type", [
  // Forward operations (from tool calls)
  z.object({
    type: z.literal("add_event"),
    title: z.string().min(1),
    startAt: iso,
    endAt: iso,
    allDay: z.boolean(),
    participantIds: z.array(z.number().int()),
    location: z.string().nullable(),
    // Optional so pending actions saved before these existed still validate.
    rrule: z.string().nullable().optional(),
    notes: z.string().nullable().optional(),
  }),
  /** occurrenceStart null = the whole event (or whole repeating series). */
  z.object({ type: z.literal("cancel_event"), eventId: z.number().int(), occurrenceStart: iso.nullable() }),
  /** occurrenceStart set = move just that occurrence of a repeating event (exclude it and
   * add a one-off copy at startAt/endAt); null = move the event / series base itself. */
  z.object({
    type: z.literal("move_event"),
    eventId: z.number().int(),
    occurrenceStart: iso.nullable(),
    startAt: iso,
    endAt: iso,
  }),
  z.object({
    type: z.literal("add_shopping_items"),
    items: z.array(z.object({ name: z.string().min(1), category })).min(1),
  }),
  z.object({ type: z.literal("remove_shopping_items"), itemIds: z.array(z.number().int()).min(1) }),
  /** One row per member; more than one member shares a fresh shareGroupId (§5.4). */
  z.object({
    type: z.literal("add_todo"),
    text: z.string().min(1),
    memberIds: z.array(z.number().int()).min(1),
    dueDate: dateOnly.nullable(),
    priority: z.boolean(),
  }),
  z.object({ type: z.literal("create_packing_rule"), rule: packingRuleSnapshotSchema }),
  /** Full replace of an existing rule; its inverse is the same op with the previous snapshot. */
  z.object({ type: z.literal("replace_packing_rule"), ruleId: z.number().int(), rule: packingRuleSnapshotSchema }),
  /** missingOk: set on undo inverses, so undoing after a hand delete isn't an error. */
  z.object({ type: z.literal("delete_packing_rule"), ruleId: z.number().int(), missingOk: z.boolean().optional() }),
  z.object({
    type: z.literal("add_packing_extras"),
    date: dateOnly,
    memberIds: z.array(z.number().int()).min(1),
    items: z.array(z.object({ text: z.string().min(1), kind: packingKind })).min(1),
    eventId: z.number().int().nullable(),
  }),
  z.object({
    type: z.literal("add_memory"),
    text: z.string().min(1),
    category: memoryCategory,
    memberId: z.number().int().nullable(),
  }),
  z.object({ type: z.literal("delete_memory"), memoryId: z.number().int(), missingOk: z.boolean().optional() }),
  z.object({
    type: z.literal("add_gift_ideas"),
    target: giftTarget,
    ideas: z.array(z.object(giftDetails)).min(1),
    occasion: giftOccasion,
    isPrivate: z.boolean(),
  }),
  /** Its inverse is the same op with the previous values (givenOn only ever set there). */
  z.object({
    type: z.literal("update_gift_idea"),
    ideaId: z.number().int(),
    patch: z
      .object({ ...giftDetails, occasion: giftOccasion, status: giftStatus, isPrivate: z.boolean(), givenOn: dateOnly.nullable() })
      .partial(),
  }),
  z.object({ type: z.literal("remove_gift_idea"), ideaId: z.number().int() }),
  z.object({ type: z.literal("add_birthday"), title: z.string().min(1), date: dateOnly }),
  z.object({ type: z.literal("change_birthday"), occasionId: z.number().int(), date: dateOnly }),
  // Inverse operations (only ever produced by executeOp, used by undo)
  z.object({ type: z.literal("delete_event"), eventId: z.number().int() }),
  z.object({ type: z.literal("restore_event"), eventId: z.number().int() }),
  z.object({ type: z.literal("restore_occurrence"), eventId: z.number().int(), occurrenceStart: iso }),
  z.object({
    type: z.literal("set_event_times"),
    eventId: z.number().int(),
    startAt: iso,
    endAt: iso,
    rrule: z.string().nullable(),
  }),
  z.object({ type: z.literal("delete_shopping_items"), itemIds: z.array(z.number().int()).min(1) }),
  z.object({
    type: z.literal("restore_shopping_items"),
    items: z.array(z.object({ name: z.string(), category, checked: z.boolean() })).min(1),
  }),
  z.object({ type: z.literal("delete_todos"), todoIds: z.array(z.number().int()).min(1) }),
  z.object({ type: z.literal("restore_packing_rule"), rule: packingRuleSnapshotSchema }),
  z.object({ type: z.literal("delete_packing_extras"), extraIds: z.array(z.number().int()).min(1) }),
  z.object({ type: z.literal("restore_memory"), memory: memorySnapshotSchema }),
  z.object({
    type: z.literal("undo_add_gift_ideas"),
    ideaIds: z.array(z.number().int()).min(1),
    createdPersonId: z.number().int().nullable(),
  }),
  z.object({
    type: z.literal("restore_gift_idea"),
    idea: z.object({
      ...giftDetails,
      target: giftTarget,
      occasion: giftOccasion,
      status: giftStatus,
      givenOn: dateOnly.nullable(),
      isPrivate: z.boolean(),
      addedByUserId: z.string(),
      source,
    }),
  }),
  z.object({ type: z.literal("delete_birthday"), occasionId: z.number().int() }),
]);

export type Op = z.infer<typeof opSchema>;

export const DESTRUCTIVE_OPS: ReadonlySet<Op["type"]> = new Set<Op["type"]>([
  "cancel_event",
  "move_event",
  "remove_shopping_items",
  "replace_packing_rule",
  "delete_packing_rule",
  "delete_memory",
  "remove_gift_idea",
  "change_birthday",
]);

/** Ops whose audit rows mention gift ideas: history shows them only to whoever made them
 * (lib/assistant/web.ts#listRecentBatches), since they may be secret from the other parent. */
export const GIFT_OPS: ReadonlySet<string> = new Set<Op["type"]>([
  "add_gift_ideas",
  "update_gift_idea",
  "remove_gift_idea",
  "undo_add_gift_ideas",
  "restore_gift_idea",
]);

/** An error whose message is safe and useful to send back to the parent. */
export class UserFacingError extends Error {}

export type OpOutcome = { result: Record<string, unknown>; inverse: Op[] };

async function findFamilyEvent(ctx: FamilyContext, eventId: number) {
  const event = await prisma.calendarEvent.findFirst({
    where: { id: eventId, familyGroupId: ctx.familyGroupId },
    include: { participants: true },
  });
  if (!event) throw new UserFacingError("I couldn't find that event any more.");
  return event;
}

async function familyShoppingItems(ctx: FamilyContext, itemIds: number[]) {
  return prisma.shoppingItem.findMany({
    where: { id: { in: itemIds }, shoppingList: { familyGroupId: ctx.familyGroupId } },
  });
}

/** Domain libs throw ApiError (meant for HTTP); turn it into a message for the parent. */
async function viaDomain<T>(fn: () => Promise<T>, messages: Partial<Record<number, string>> = {}): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof ApiError) {
      throw new UserFacingError(messages[error.status] ?? `I couldn't do that (${error.message}).`);
    }
    throw error;
  }
}

const ruleInclude = { items: { orderBy: { order: "asc" as const } }, members: true } as const;

async function findFamilyRule(ctx: FamilyContext, ruleId: number) {
  return prisma.packingRule.findFirst({ where: { id: ruleId, familyGroupId: ctx.familyGroupId }, include: ruleInclude });
}

/** Snapshot of a stored rule, for undo. */
function snapshotRule(rule: NonNullable<Awaited<ReturnType<typeof findFamilyRule>>>): PackingRuleSnapshot {
  return {
    name: rule.name,
    trigger: rule.trigger,
    matchKeywords: rule.matchKeywords,
    daysOfWeek: rule.daysOfWeek,
    memberIds: rule.members.map((m) => m.familyMemberId),
    items: [...rule.items].sort((a, b) => a.order - b.order).map((i) => ({ text: i.text, kind: i.kind })),
    activeDuringHoliday: rule.activeDuringHoliday,
    reminderLeadMinutes: rule.reminderLeadMinutes,
    active: rule.active,
    source: rule.source,
  };
}

/** A snapshot as lib/packing's validated input (same zod schema as the API routes). */
function ruleInput(rule: PackingRuleSnapshot) {
  return packingRuleSchema.parse({
    name: rule.name,
    trigger: rule.trigger,
    matchKeywords: rule.matchKeywords,
    daysOfWeek: rule.daysOfWeek,
    memberIds: rule.memberIds,
    items: rule.items,
    activeDuringHoliday: rule.activeDuringHoliday,
    reminderLeadMinutes: rule.reminderLeadMinutes,
    active: rule.active,
  });
}

const RULE_ERRORS = (name: string) => ({
  409: `There's already a packing rule called ${name}.`,
  404: "I couldn't find that packing rule any more.",
  400: "Someone on that packing rule isn't in the family any more.",
});

const GIFT_ERRORS = {
  404: "I couldn't find that gift idea any more.",
  403: "Only the person who added that gift idea can change it.",
};

/** Restore keeps only members still in the family (a removed child shouldn't block undo). */
async function memberIdsStillInFamily(ctx: FamilyContext, ids: number[]): Promise<number[]> {
  if (ids.length === 0) return [];
  const found = await prisma.familyMember.findMany({
    where: { id: { in: ids }, familyGroupId: ctx.familyGroupId },
    select: { id: true },
  });
  const present = new Set(found.map((m) => m.id));
  return ids.filter((id) => present.has(id));
}

export async function executeOp(ctx: FamilyContext, op: Op): Promise<OpOutcome> {
  const familyGroupId = ctx.familyGroupId;

  switch (op.type) {
    case "add_event": {
      const event = await prisma.calendarEvent.create({
        data: {
          title: op.title,
          location: op.location,
          startAt: new Date(op.startAt),
          endAt: new Date(op.endAt),
          allDay: op.allDay,
          rrule: op.rrule ?? null,
          notes: op.notes ?? null,
          familyGroupId,
          createdByUserId: ctx.user.id,
          participants: { create: op.participantIds.map((familyMemberId) => ({ familyMemberId })) },
        },
      });
      publishDomainEvent({ type: "CALENDAR_EVENT_CREATED", familyGroupId });
      return { result: { eventId: event.id }, inverse: [{ type: "delete_event", eventId: event.id }] };
    }

    case "cancel_event": {
      const event = await findFamilyEvent(ctx, op.eventId);
      if (event.cancelledAt) throw new UserFacingError(`${event.title} is already cancelled.`);
      if (op.occurrenceStart) {
        await prisma.calendarEvent.update({
          where: { id: event.id },
          data: { excludedStarts: { push: new Date(op.occurrenceStart) } },
        });
        publishDomainEvent({ type: "CALENDAR_EVENT_UPDATED", familyGroupId });
        return {
          result: { eventId: event.id, occurrenceStart: op.occurrenceStart },
          inverse: [{ type: "restore_occurrence", eventId: event.id, occurrenceStart: op.occurrenceStart }],
        };
      }
      await prisma.calendarEvent.update({ where: { id: event.id }, data: { cancelledAt: new Date() } });
      publishDomainEvent({ type: "CALENDAR_EVENT_DELETED", familyGroupId });
      return { result: { eventId: event.id }, inverse: [{ type: "restore_event", eventId: event.id }] };
    }

    case "move_event": {
      const event = await findFamilyEvent(ctx, op.eventId);
      if (event.cancelledAt) throw new UserFacingError(`${event.title} has been cancelled.`);
      if (op.occurrenceStart) {
        // One occurrence of a series: exclude it and add a one-off copy at the new time.
        const copy = await prisma.$transaction(async (tx) => {
          await tx.calendarEvent.update({
            where: { id: event.id },
            data: { excludedStarts: { push: new Date(op.occurrenceStart!) } },
          });
          return tx.calendarEvent.create({
            data: {
              title: event.title,
              notes: event.notes,
              location: event.location,
              startAt: new Date(op.startAt),
              endAt: new Date(op.endAt),
              allDay: event.allDay,
              familyGroupId,
              createdByUserId: ctx.user.id,
              participants: {
                create: event.participants.map((p) => ({ familyMemberId: p.familyMemberId })),
              },
            },
          });
        });
        publishDomainEvent({ type: "CALENDAR_EVENT_UPDATED", familyGroupId });
        return {
          result: { eventId: event.id, movedCopyId: copy.id },
          inverse: [
            { type: "delete_event", eventId: copy.id },
            { type: "restore_occurrence", eventId: event.id, occurrenceStart: op.occurrenceStart },
          ],
        };
      }
      const startAt = new Date(op.startAt);
      let rrule = event.rrule;
      if (rrule) {
        // Same weekday/day-of-month rules as the web editor (lib/calendar.ts).
        const timezone = await getFamilyTimezone(familyGroupId);
        rrule = buildRRule(parseRecurrencePreset(rrule), startAt, timezone, getRecurrenceUntil(rrule));
      }
      await prisma.calendarEvent.update({
        where: { id: event.id },
        data: { startAt, endAt: new Date(op.endAt), rrule },
      });
      publishDomainEvent({ type: "CALENDAR_EVENT_UPDATED", familyGroupId });
      return {
        result: { eventId: event.id },
        inverse: [
          {
            type: "set_event_times",
            eventId: event.id,
            startAt: event.startAt.toISOString(),
            endAt: event.endAt.toISOString(),
            rrule: event.rrule,
          },
        ],
      };
    }

    case "add_shopping_items": {
      const list = await getOrCreateShoppingList(familyGroupId);
      const ids: number[] = [];
      for (const item of op.items) {
        const created = await prisma.shoppingItem.create({
          data: { shoppingListId: list.id, name: item.name, category: item.category },
        });
        ids.push(created.id);
      }
      publishDomainEvent({ type: "SHOPPING_ITEM_CREATED", familyGroupId });
      return { result: { itemIds: ids }, inverse: [{ type: "delete_shopping_items", itemIds: ids }] };
    }

    case "remove_shopping_items": {
      const items = await familyShoppingItems(ctx, op.itemIds);
      if (items.length === 0) throw new UserFacingError("Those items are no longer on the list.");
      await prisma.shoppingItem.deleteMany({ where: { id: { in: items.map((i) => i.id) } } });
      publishDomainEvent({ type: "SHOPPING_ITEM_DELETED", familyGroupId });
      return {
        result: { removed: items.map((i) => i.id) },
        inverse: [
          {
            type: "restore_shopping_items",
            items: items.map((i) => ({ name: i.name, category: i.category, checked: i.checked })),
          },
        ],
      };
    }

    case "add_todo": {
      const owners = await prisma.familyMember.count({
        where: { id: { in: op.memberIds }, familyGroupId },
      });
      if (owners !== new Set(op.memberIds).size) throw new UserFacingError("Someone on that to-do isn't in the family any more.");
      const shareGroupId = op.memberIds.length > 1 ? randomUUID() : null;
      const dueDate = dueDateFromInput(op.dueDate) ?? null;
      const created = await prisma.$transaction(
        op.memberIds.map((userId) =>
          prisma.todo.create({ data: { text: op.text, userId, priority: op.priority, dueDate, shareGroupId } })
        )
      );
      publishDomainEvent({ type: "TODO_CREATED", familyGroupId });
      const todoIds = created.map((t) => t.id);
      return { result: { todoIds, shareGroupId }, inverse: [{ type: "delete_todos", todoIds }] };
    }

    case "create_packing_rule": {
      const rule = await viaDomain(
        () => createPackingRule(ctx, ruleInput(op.rule), { source: "ASSISTANT" }),
        RULE_ERRORS(op.rule.name)
      );
      return { result: { ruleId: rule.id }, inverse: [{ type: "delete_packing_rule", ruleId: rule.id, missingOk: true }] };
    }

    case "replace_packing_rule": {
      const existing = await findFamilyRule(ctx, op.ruleId);
      if (!existing) throw new UserFacingError("I couldn't find that packing rule any more.");
      const previous = snapshotRule(existing);
      await viaDomain(() => updatePackingRule(ctx, existing.id, ruleInput(op.rule)), RULE_ERRORS(op.rule.name));
      return {
        result: { ruleId: existing.id },
        inverse: [{ type: "replace_packing_rule", ruleId: existing.id, rule: previous }],
      };
    }

    case "delete_packing_rule": {
      const existing = await findFamilyRule(ctx, op.ruleId);
      if (!existing) {
        if (op.missingOk) return { result: { deleted: null }, inverse: [] };
        throw new UserFacingError("I couldn't find that packing rule any more.");
      }
      const previous = snapshotRule(existing);
      await viaDomain(() => deletePackingRule(ctx, existing.id), RULE_ERRORS(existing.name));
      return { result: { deleted: existing.id }, inverse: [{ type: "restore_packing_rule", rule: previous }] };
    }

    case "restore_packing_rule": {
      const memberIds = await memberIdsStillInFamily(ctx, op.rule.memberIds);
      const rule = await viaDomain(
        () => createPackingRule(ctx, ruleInput({ ...op.rule, memberIds }), { source: op.rule.source ?? "ASSISTANT" }),
        RULE_ERRORS(op.rule.name)
      );
      return { result: { ruleId: rule.id }, inverse: [] };
    }

    case "add_packing_extras": {
      const extras = await viaDomain(
        () =>
          createPackingExtras(
            ctx,
            { date: op.date, familyMemberIds: op.memberIds, items: op.items, eventId: op.eventId },
            { source: "ASSISTANT" }
          ),
        { 400: "Someone on that packing list, or its event, isn't in the family any more." }
      );
      const extraIds = extras.map((e) => e.id);
      return { result: { extraIds }, inverse: [{ type: "delete_packing_extras", extraIds }] };
    }

    case "add_memory": {
      const memory = await viaDomain(
        () => createMemory(ctx, { text: op.text, category: op.category, familyMemberId: op.memberId }, { source: "ASSISTANT" }),
        { 400: "That family member isn't in the family any more." }
      );
      return { result: { memoryId: memory.id }, inverse: [{ type: "delete_memory", memoryId: memory.id, missingOk: true }] };
    }

    case "delete_memory": {
      const existing = await prisma.assistantMemory.findFirst({ where: { id: op.memoryId, familyGroupId } });
      if (!existing) {
        if (op.missingOk) return { result: { deleted: null }, inverse: [] };
        throw new UserFacingError("I couldn't find that household fact any more.");
      }
      await viaDomain(() => deleteMemory(ctx, existing.id), { 404: "I couldn't find that household fact any more." });
      return {
        result: { deleted: existing.id },
        inverse: [
          {
            type: "restore_memory",
            memory: {
              text: existing.text,
              category: existing.category,
              memberId: existing.familyMemberId,
              source: existing.source,
            },
          },
        ],
      };
    }

    case "restore_memory": {
      const [memberId] = op.memory.memberId != null ? await memberIdsStillInFamily(ctx, [op.memory.memberId]) : [];
      const memory = await createMemory(
        ctx,
        { text: op.memory.text, category: op.memory.category, familyMemberId: memberId ?? null },
        { source: op.memory.source ?? "ASSISTANT" }
      );
      return { result: { memoryId: memory.id }, inverse: [] };
    }

    case "add_gift_ideas": {
      const { ideaIds, personId, personCreated } = await viaDomain(
        () =>
          addGiftIdeas(
            ctx,
            op.target,
            op.ideas.map((idea) => ({ ...idea, occasion: op.occasion, isPrivate: op.isPrivate })),
            { source: "ASSISTANT" }
          ),
        { 404: "That person isn't in the family any more." }
      );
      return {
        result: { ideaIds },
        inverse: [{ type: "undo_add_gift_ideas", ideaIds, createdPersonId: personCreated ? personId : null }],
      };
    }

    case "update_gift_idea": {
      const previous = await viaDomain(async () => {
        const before = snapshotIdea(await findVisibleIdea(ctx, op.ideaId));
        await updateGiftIdea(ctx, op.ideaId, op.patch);
        return before;
      }, GIFT_ERRORS);
      // Put back only what this changed, so later edits to other fields survive an undo.
      const inverse: Record<string, unknown> = {};
      for (const key of Object.keys(op.patch) as (keyof typeof op.patch)[]) {
        if (op.patch[key] !== undefined) inverse[key] = previous[key];
      }
      if (op.patch.status !== undefined) inverse.givenOn = previous.givenOn;
      return {
        result: { ideaId: op.ideaId },
        inverse: [{ type: "update_gift_idea", ideaId: op.ideaId, patch: inverse }],
      };
    }

    case "remove_gift_idea": {
      const idea = await viaDomain(async () => {
        const before = snapshotIdea(await findVisibleIdea(ctx, op.ideaId));
        await deleteGiftIdea(ctx, op.ideaId);
        return before;
      }, GIFT_ERRORS);
      return { result: { deleted: op.ideaId }, inverse: [{ type: "restore_gift_idea", idea }] };
    }

    case "undo_add_gift_ideas": {
      await viaDomain(() => undoAddGiftIdeas(ctx, op.ideaIds, op.createdPersonId));
      return { result: { deleted: op.ideaIds }, inverse: [] };
    }

    case "restore_gift_idea": {
      const ideaId = await viaDomain(() => restoreGiftIdea(ctx, op.idea), {
        404: "That person isn't in the family any more.",
      });
      return { result: { ideaId }, inverse: [] };
    }

    case "add_birthday": {
      const occasion = await createSpecialOccasion(ctx, {
        title: op.title,
        type: "BIRTHDAY",
        originalDate: dueDateFromInput(op.date)!,
      });
      return { result: { occasionId: occasion.id }, inverse: [{ type: "delete_birthday", occasionId: occasion.id }] };
    }

    case "change_birthday": {
      const existing = await prisma.specialOccasion.findFirst({ where: { id: op.occasionId, familyGroupId } });
      if (!existing) throw new UserFacingError("I couldn't find that birthday any more.");
      await updateSpecialOccasion(ctx, existing.id, { originalDate: dueDateFromInput(op.date)! });
      return {
        result: { occasionId: existing.id },
        inverse: [
          { type: "change_birthday", occasionId: existing.id, date: existing.originalDate.toISOString().slice(0, 10) },
        ],
      };
    }

    case "delete_birthday": {
      await prisma.specialOccasion.deleteMany({ where: { id: op.occasionId, familyGroupId } });
      publishDomainEvent({ type: "SPECIAL_OCCASION_DELETED", familyGroupId });
      return { result: { deleted: op.occasionId }, inverse: [] };
    }

    case "delete_todos": {
      await prisma.todo.deleteMany({ where: { id: { in: op.todoIds }, familyMember: { familyGroupId } } });
      publishDomainEvent({ type: "TODO_DELETED", familyGroupId });
      return { result: { deleted: op.todoIds }, inverse: [] };
    }

    case "delete_packing_extras": {
      await prisma.packingExtra.deleteMany({ where: { id: { in: op.extraIds }, familyGroupId } });
      publishDomainEvent({ type: "PACKING_EXTRA_DELETED", familyGroupId });
      return { result: { deleted: op.extraIds }, inverse: [] };
    }

    case "delete_event": {
      await prisma.calendarEvent.deleteMany({ where: { id: op.eventId, familyGroupId } });
      publishDomainEvent({ type: "CALENDAR_EVENT_DELETED", familyGroupId });
      return { result: { deleted: op.eventId }, inverse: [] };
    }

    case "restore_event": {
      await prisma.calendarEvent.updateMany({
        where: { id: op.eventId, familyGroupId },
        data: { cancelledAt: null },
      });
      publishDomainEvent({ type: "CALENDAR_EVENT_UPDATED", familyGroupId });
      return { result: { restored: op.eventId }, inverse: [] };
    }

    case "restore_occurrence": {
      const event = await findFamilyEvent(ctx, op.eventId);
      const target = new Date(op.occurrenceStart).getTime();
      await prisma.calendarEvent.update({
        where: { id: event.id },
        data: { excludedStarts: event.excludedStarts.filter((d) => d.getTime() !== target) },
      });
      publishDomainEvent({ type: "CALENDAR_EVENT_UPDATED", familyGroupId });
      return { result: { restored: op.eventId, occurrenceStart: op.occurrenceStart }, inverse: [] };
    }

    case "set_event_times": {
      await prisma.calendarEvent.updateMany({
        where: { id: op.eventId, familyGroupId },
        data: { startAt: new Date(op.startAt), endAt: new Date(op.endAt), rrule: op.rrule },
      });
      publishDomainEvent({ type: "CALENDAR_EVENT_UPDATED", familyGroupId });
      return { result: { eventId: op.eventId }, inverse: [] };
    }

    case "delete_shopping_items": {
      const items = await familyShoppingItems(ctx, op.itemIds);
      await prisma.shoppingItem.deleteMany({ where: { id: { in: items.map((i) => i.id) } } });
      publishDomainEvent({ type: "SHOPPING_ITEM_DELETED", familyGroupId });
      return { result: { removed: items.map((i) => i.id) }, inverse: [] };
    }

    case "restore_shopping_items": {
      const list = await getOrCreateShoppingList(familyGroupId);
      await prisma.shoppingItem.createMany({
        data: op.items.map((i) => ({
          shoppingListId: list.id,
          name: i.name,
          category: i.category,
          checked: i.checked,
          checkedAt: i.checked ? new Date() : null,
        })),
      });
      publishDomainEvent({ type: "SHOPPING_ITEM_CREATED", familyGroupId });
      return { result: { restored: op.items.length }, inverse: [] };
    }
  }
}

export function formatDay(date: Date, timezone: string): string {
  return DateTime.fromJSDate(date, { zone: timezone }).toFormat("ccc d LLL");
}

export function formatDayTime(date: Date, timezone: string): string {
  return DateTime.fromJSDate(date, { zone: timezone }).toFormat("ccc d LLL HH:mm");
}
