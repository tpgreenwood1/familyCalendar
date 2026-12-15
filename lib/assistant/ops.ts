import { z } from "zod";
import { DateTime } from "luxon";
import { prisma } from "@/lib/prisma";
import type { FamilyContext } from "@/lib/authz";
import { getFamilyTimezone } from "@/lib/calendar";
import { buildRRule, getRecurrenceUntil, parseRecurrencePreset } from "@/lib/recurrence";
import { getOrCreateShoppingList } from "@/lib/shopping";
import { publishDomainEvent } from "@/lib/realtime";

/**
 * Concrete, fully-resolved operations (docs/ASSISTANT.md §2). A WhatsApp tool call is
 * resolved into these *before* the parent is asked to confirm (lib/assistant/resolve.ts),
 * stored as JSON on PendingAction, re-validated with `opSchema` when read back, and only
 * then executed. Executing an op returns its inverse ops, stored on ActionAudit for "undo".
 */

const iso = z.iso.datetime();
const category = z.enum(["GROCERIES", "OTHER"]);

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
]);

export type Op = z.infer<typeof opSchema>;

export const DESTRUCTIVE_OPS: ReadonlySet<Op["type"]> = new Set<Op["type"]>([
  "cancel_event",
  "move_event",
  "remove_shopping_items",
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
