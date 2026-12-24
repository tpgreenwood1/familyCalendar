import { DateTime } from "luxon";
import { prisma } from "@/lib/prisma";
import type { FamilyContext } from "@/lib/authz";
import { expandOccurrences, parseRecurrencePreset } from "@/lib/recurrence";
import { capitalize } from "@/lib/textFormat";
import type { ToolCall, ToolInput } from "@/lib/assistant/tools";
import { formatDay, formatDayTime, UserFacingError, type Op } from "@/lib/assistant/ops";

/**
 * Turns a validated mutating tool call into concrete Ops plus a plain-English summary, by
 * checking it against the family's actual data. The summary the parent confirms is built
 * here from the database, never taken from the model's text, so "Yes" always means exactly
 * what will run. Anything that doesn't check out becomes a UserFacingError reply.
 */

export type Proposal = { op: Op; summary: string };
export type Resolution = { proposals: Proposal[]; notes: string[] };

/** senderName: the parent's allowlist name; "me"/"I"/that name resolve to their own roster
 * card (the FamilyMember linked to ctx.user), whatever that card is called (e.g. "Dad"). */
type ResolveEnv = { ctx: FamilyContext; timezone: string; now: Date; senderName?: string };

/** Longest multi-day all-day event the assistant will add in one go. */
const MAX_MULTI_DAY = 31;

function localDateTime(date: string, time: string, timezone: string): DateTime {
  const dt = DateTime.fromISO(`${date}T${time}`, { zone: timezone });
  if (!dt.isValid) throw new UserFacingError(`I couldn't understand the date ${date} ${time}.`);
  return dt;
}

function localDay(date: string, timezone: string): DateTime {
  const dt = DateTime.fromISO(date, { zone: timezone });
  if (!dt.isValid) throw new UserFacingError(`I couldn't understand the date ${date}.`);
  return dt.startOf("day");
}

async function loadEvent(env: ResolveEnv, eventId: number) {
  const event = await prisma.calendarEvent.findFirst({
    where: { id: eventId, familyGroupId: env.ctx.familyGroupId, cancelledAt: null },
    include: { participants: { include: { familyMember: true } } },
  });
  if (!event) throw new UserFacingError("I couldn't find that event on the calendar.");
  return event;
}

type LoadedEvent = Awaited<ReturnType<typeof loadEvent>>;

/** The specific occurrence a tool call refers to, or null for "the series as a whole". */
function findOccurrence(
  env: ResolveEnv,
  event: LoadedEvent,
  occurrenceDate: string | undefined,
  needSpecific: boolean
): { startAt: Date; endAt: Date } | null {
  if (!event.rrule) {
    if (occurrenceDate) {
      const day = localDay(occurrenceDate, env.timezone);
      if (!DateTime.fromJSDate(event.startAt, { zone: env.timezone }).hasSame(day, "day")) {
        throw new UserFacingError(
          `${event.title} is on ${formatDay(event.startAt, env.timezone)}, not ${day.toFormat("ccc d LLL")}.`
        );
      }
    }
    return { startAt: event.startAt, endAt: event.endAt };
  }

  if (!occurrenceDate) {
    if (needSpecific) throw new UserFacingError(`Which date's ${event.title} do you mean?`);
    return null;
  }
  const day = localDay(occurrenceDate, env.timezone);
  const matches = expandOccurrences(event, day.toJSDate(), day.endOf("day").toJSDate(), env.timezone).filter(
    (o) => DateTime.fromJSDate(o.startAt, { zone: env.timezone }).hasSame(day, "day")
  );
  if (matches.length !== 1) {
    throw new UserFacingError(`${event.title} isn't on ${day.toFormat("ccc d LLL")}.`);
  }
  return matches[0];
}

function participantsSuffix(event: LoadedEvent): string {
  const names = event.participants.map((p) => p.familyMember.name);
  return names.length ? ` (${names.join(", ")})` : "";
}

async function resolveAddEvent(env: ResolveEnv, input: ToolInput<"add_event">): Promise<Resolution> {
  const { timezone } = env;
  const allDay = !input.start_time;
  if (input.end_date && !allDay) {
    throw new UserFacingError("I can only add events spanning several days as all-day events. Should it be all day?");
  }
  const start = allDay ? localDay(input.date, timezone) : localDateTime(input.date, input.start_time!, timezone);
  // All-day events end at midnight after their last day, the same as the web editor
  // (lib/calendar.ts#createCalendarEvent).
  const lastDay = input.end_date ? localDay(input.end_date, timezone) : start;
  if (lastDay < start) throw new UserFacingError("The end date is before the start date. Which dates did you mean?");
  if (lastDay.diff(start, "days").days >= MAX_MULTI_DAY) {
    throw new UserFacingError(`That's more than ${MAX_MULTI_DAY} days. Please add it from the calendar instead.`);
  }
  const end = allDay ? lastDay.plus({ days: 1 }) : start.plus({ minutes: input.duration_minutes ?? 60 });

  const cutoff = allDay ? DateTime.fromJSDate(env.now, { zone: timezone }).startOf("day") : DateTime.fromJSDate(env.now);
  if (start < cutoff) {
    throw new UserFacingError(`${start.toFormat("ccc d LLL")} is in the past. Which date did you mean?`);
  }

  const members = await prisma.familyMember.findMany({
    where: { familyGroupId: env.ctx.familyGroupId, active: true },
  });
  const self = members.find((m) => m.linkedUserId === env.ctx.user.id) ?? null;
  const selfNames = new Set(["me", "myself", "i", env.senderName?.trim().toLowerCase()].filter(Boolean));
  const participantIds: number[] = [];
  const names: string[] = [];
  for (const raw of input.participant_names ?? []) {
    const wanted = raw.trim().toLowerCase();
    const member =
      members.find((m) => m.name.toLowerCase() === wanted) ??
      members.find((m) => m.name.toLowerCase().split(/\s+/)[0] === wanted) ??
      (selfNames.has(wanted) ? self : undefined);
    if (!member) throw new UserFacingError(`I don't know who "${raw}" is in the family.`);
    if (!participantIds.includes(member.id)) {
      participantIds.push(member.id);
      names.push(member.name);
    }
  }

  const title = input.title.trim();
  const when = !allDay
    ? start.toFormat("ccc d LLL 'at' HH:mm")
    : lastDay > start
      ? `${start.toFormat("ccc d LLL")} to ${lastDay.toFormat("ccc d LLL")} (all day)`
      : `${start.toFormat("ccc d LLL")} (all day)`;
  return {
    proposals: [
      {
        op: {
          type: "add_event",
          title,
          startAt: start.toUTC().toISO()!,
          endAt: end.toUTC().toISO()!,
          allDay,
          participantIds,
          location: input.location?.trim() || null,
        },
        summary: `Add ${title}${names.length ? ` (${names.join(", ")})` : ""} ${lastDay > start ? "from" : "on"} ${when}`,
      },
    ],
    notes: [],
  };
}

async function resolveCancelEvent(env: ResolveEnv, input: ToolInput<"cancel_event">): Promise<Resolution> {
  const event = await loadEvent(env, input.event_id);
  const who = participantsSuffix(event);

  if (event.rrule && input.scope === "series") {
    const preset = parseRecurrencePreset(event.rrule);
    return {
      proposals: [
        {
          op: { type: "cancel_event", eventId: event.id, occurrenceStart: null },
          summary: `Cancel every ${event.title}${who} (the whole ${preset} series)`,
        },
      ],
      notes: [],
    };
  }

  const occurrence = findOccurrence(env, event, input.occurrence_date, true)!;
  return {
    proposals: [
      {
        op: {
          type: "cancel_event",
          eventId: event.id,
          occurrenceStart: event.rrule ? occurrence.startAt.toISOString() : null,
        },
        summary: `Cancel ${event.title}${who} on ${formatDayTime(occurrence.startAt, env.timezone)}${
          event.rrule ? " (just this one)" : ""
        }`,
      },
    ],
    notes: [],
  };
}

async function resolveMoveEvent(env: ResolveEnv, input: ToolInput<"move_event">): Promise<Resolution> {
  const { timezone } = env;
  if (!input.new_date && !input.new_start_time) {
    throw new UserFacingError("When should I move it to?");
  }
  const event = await loadEvent(env, input.event_id);
  const series = !!event.rrule && input.scope === "series";

  // The occurrence being moved: the dated one, or for a series with no date, the next one.
  let occurrence = findOccurrence(env, event, input.occurrence_date, !series);
  if (!occurrence) {
    const next = expandOccurrences(
      event,
      env.now,
      DateTime.fromJSDate(env.now).plus({ days: 400 }).toJSDate(),
      timezone
    )[0];
    if (!next) throw new UserFacingError(`${event.title} has no upcoming dates to move.`);
    occurrence = next;
  }

  const oldLocal = DateTime.fromJSDate(occurrence.startAt, { zone: timezone });
  const newDay = input.new_date ? localDay(input.new_date, timezone) : oldLocal.startOf("day");
  const newLocal = event.allDay
    ? newDay
    : localDateTime(newDay.toISODate()!, input.new_start_time ?? oldLocal.toFormat("HH:mm"), timezone);
  if (newLocal.toMillis() === oldLocal.toMillis()) {
    throw new UserFacingError(`${event.title} is already at that time.`);
  }
  const durationMs = occurrence.endAt.getTime() - occurrence.startAt.getTime();
  const fromText = formatDayTime(occurrence.startAt, timezone);
  const toText = event.allDay ? newLocal.toFormat("ccc d LLL") : newLocal.toFormat("ccc d LLL HH:mm");
  const who = participantsSuffix(event);

  if (series) {
    // Shift the series base by the same calendar-day offset and set the new time of day,
    // computed in local time so a DST change between base and occurrence doesn't skew it.
    const dayShift = Math.round(newLocal.startOf("day").diff(oldLocal.startOf("day"), "days").days);
    const baseLocal = DateTime.fromJSDate(event.startAt, { zone: timezone })
      .plus({ days: dayShift })
      .set({ hour: newLocal.hour, minute: newLocal.minute });
    const baseDuration = event.endAt.getTime() - event.startAt.getTime();
    return {
      proposals: [
        {
          op: {
            type: "move_event",
            eventId: event.id,
            occurrenceStart: null,
            startAt: baseLocal.toUTC().toISO()!,
            endAt: new Date(baseLocal.toMillis() + baseDuration).toISOString(),
          },
          summary: `Move the whole ${event.title}${who} series: ${fromText} becomes ${toText}, and the same for every other date`,
        },
      ],
      notes: [],
    };
  }

  return {
    proposals: [
      {
        op: {
          type: "move_event",
          eventId: event.id,
          occurrenceStart: event.rrule ? occurrence.startAt.toISOString() : null,
          startAt: newLocal.toUTC().toISO()!,
          endAt: new Date(newLocal.toMillis() + durationMs).toISOString(),
        },
        summary: `Move ${event.title}${who} from ${fromText} to ${toText}${event.rrule ? " (just this one)" : ""}`,
      },
    ],
    notes: [],
  };
}

async function currentShoppingItems(env: ResolveEnv) {
  return prisma.shoppingItem.findMany({
    where: { shoppingList: { familyGroupId: env.ctx.familyGroupId } },
    orderBy: { createdAt: "asc" },
  });
}

async function resolveAddShopping(env: ResolveEnv, input: ToolInput<"add_shopping_items">): Promise<Resolution> {
  const existing = await currentShoppingItems(env);
  const onList = new Set(existing.filter((i) => !i.checked).map((i) => i.name.toLowerCase()));
  const items: { name: string; category: "GROCERIES" | "OTHER" }[] = [];
  const already: string[] = [];
  for (const item of input.items) {
    const name = capitalize(item.name.trim());
    if (onList.has(name.toLowerCase())) {
      already.push(name);
      continue;
    }
    onList.add(name.toLowerCase());
    items.push({ name, category: item.category ?? "GROCERIES" });
  }
  return {
    proposals: items.length
      ? [
          {
            op: { type: "add_shopping_items", items },
            summary: `Add ${items.map((i) => i.name).join(", ")} to the shopping list`,
          },
        ]
      : [],
    notes: already.length ? [`${already.join(", ")} ${already.length === 1 ? "is" : "are"} already on the list.`] : [],
  };
}

async function resolveRemoveShopping(
  env: ResolveEnv,
  input: ToolInput<"remove_shopping_items">
): Promise<Resolution> {
  const existing = await currentShoppingItems(env);
  const items = existing.filter((i) => input.item_ids.includes(i.id));
  if (items.length === 0) throw new UserFacingError("I couldn't find those items on the shopping list.");
  return {
    proposals: [
      {
        op: { type: "remove_shopping_items", itemIds: items.map((i) => i.id) },
        summary: `Remove ${items.map((i) => i.name).join(", ")} from the shopping list`,
      },
    ],
    notes: [],
  };
}

export async function resolveToolCall(env: ResolveEnv, call: ToolCall): Promise<Resolution> {
  switch (call.name) {
    case "add_event":
      return resolveAddEvent(env, call.input);
    case "cancel_event":
      return resolveCancelEvent(env, call.input);
    case "move_event":
      return resolveMoveEvent(env, call.input);
    case "add_shopping_items":
      return resolveAddShopping(env, call.input);
    case "remove_shopping_items":
      return resolveRemoveShopping(env, call.input);
    default:
      return { proposals: [], notes: [] };
  }
}
