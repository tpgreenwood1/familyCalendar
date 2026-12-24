import { DateTime } from "luxon";
import type { FamilyMember } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import type { FamilyContext } from "@/lib/authz";
import { listFamilyEventsInRange } from "@/lib/calendar";
import { buildRRule, expandOccurrences, parseRecurrencePreset } from "@/lib/recurrence";
import { capitalize } from "@/lib/textFormat";
import { loadPantry, matchPantry, normalizeItemName } from "@/lib/assistantMemory";
import { MUTATING_TOOLS, WEEKDAY_NAMES, type ToolCall, type ToolInput } from "@/lib/assistant/tools";
import {
  formatDay,
  formatDayTime,
  UserFacingError,
  type Op,
  type PackingRuleSnapshot,
} from "@/lib/assistant/ops";

/**
 * Turns a validated mutating tool call into concrete Ops plus a plain-English summary, by
 * checking it against the family's actual data. The summary the parent confirms is built
 * here from the database, never taken from the model's text, so "Yes" always means exactly
 * what will run. Anything that doesn't check out becomes a UserFacingError reply (or, in
 * "review" mode, a blocking warning -- see ResolveMode).
 */

export type WarningCode = "duplicate" | "on_list" | "pantry" | "needs_member" | "past" | "invalid";

/**
 * Something the parent should see next to a proposal (docs/ASSISTANT_WEB.md §8.1 Draft).
 * Non-blocking: duplicate / on_list / pantry -- the web review screen defaults the draft to
 * unticked. Blocking: needs_member / past (only produced in "review" mode, where they replace
 * the UserFacingError that "message" mode throws) and invalid (previewToolCall's wrapper for a
 * UserFacingError). A proposal carrying a blocking warning must never be executed: its op may
 * be incomplete (e.g. no members), so the apply route has to refuse it (hasBlockingWarning).
 */
export type ResolveWarning = { code: WarningCode; text: string; blocking: boolean };

export type Proposal = { op: Op; summary: string; warnings: ResolveWarning[] };
export type Resolution = { proposals: Proposal[]; notes: string[] };

/**
 * "message" (default; Telegram/WhatsApp): problems throw UserFacingError, items already on
 * the shopping list are skipped with a note, and a duplicate event gets "(looks like a
 * duplicate)" in its summary. "review" (web drafts and apply): missing members and past dates
 * become blocking warnings on a still-returned proposal so the parent can fix the field, and
 * on-list items stay as proposals with an on_list warning (the parent may tick them anyway).
 */
export type ResolveMode = "message" | "review";

/** senderName: the parent's allowlist name; "me"/"I"/that name resolve to their own roster
 * card (the FamilyMember linked to ctx.user), whatever that card is called (e.g. "Dad"). */
export type ResolveEnv = {
  ctx: FamilyContext;
  timezone: string;
  now: Date;
  senderName?: string;
  mode?: ResolveMode;
};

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

/** A problem the parent can fix by editing the draft: thrown in message mode, a blocking
 * warning in review mode. */
function problem(env: ResolveEnv, warnings: ResolveWarning[], code: WarningCode, text: string): void {
  if (env.mode !== "review") throw new UserFacingError(text);
  warnings.push({ code, text, blocking: true });
}

function todayLocal(env: ResolveEnv): DateTime {
  return DateTime.fromJSDate(env.now, { zone: env.timezone }).startOf("day");
}

/** "Sam", "Alex & Jo", "Alex, Jo & Sam". */
export function joinNames(names: string[]): string {
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} & ${names[names.length - 1]}`;
}

/** "Swim kit under uniform" -> "swim kit under uniform" mid-sentence; acronyms ("PE kit") kept. */
function lowerFirst(text: string): string {
  return /^[A-Z][a-z]/.test(text) ? text.charAt(0).toLowerCase() + text.slice(1) : text;
}

/** Trims, collapses whitespace and capitalises the first letter, leaving the rest as typed
 * ("£1 donation", "PE kit"). */
function tidy(text: string): string {
  const t = text.trim().replace(/\s+/g, " ");
  return t.charAt(0).toUpperCase() + t.slice(1);
}

function truncate(text: string, max: number): string {
  const t = text.trim().replace(/\s+/g, " ");
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

function ordinal(n: number): string {
  if (n % 100 >= 11 && n % 100 <= 13) return `${n}th`;
  return `${n}${n % 10 === 1 ? "st" : n % 10 === 2 ? "nd" : n % 10 === 3 ? "rd" : "th"}`;
}

type RosterMember = Pick<FamilyMember, "id" | "name" | "role" | "linkedUserId">;

async function loadRoster(env: ResolveEnv): Promise<RosterMember[]> {
  return prisma.familyMember.findMany({
    where: { familyGroupId: env.ctx.familyGroupId, active: true },
    orderBy: { createdAt: "asc" },
  });
}

/** Roster names -> member ids: exact name, then first name, then "me"/"I"/the sender's own
 * name -> the sender's linked card. Unknown names are a UserFacingError. */
function resolveMembers(
  env: ResolveEnv,
  roster: RosterMember[],
  rawNames: string[]
): { ids: number[]; names: string[] } {
  const self = roster.find((m) => m.linkedUserId === env.ctx.user.id) ?? null;
  const selfNames = new Set(["me", "myself", "i", env.senderName?.trim().toLowerCase()].filter(Boolean));
  const ids: number[] = [];
  const names: string[] = [];
  for (const raw of rawNames) {
    const wanted = raw.trim().toLowerCase();
    const member =
      roster.find((m) => m.name.toLowerCase() === wanted) ??
      roster.find((m) => m.name.toLowerCase().split(/\s+/)[0] === wanted) ??
      (selfNames.has(wanted) ? self : undefined);
    if (!member) throw new UserFacingError(`I don't know who "${raw}" is in the family.`);
    if (!ids.includes(member.id)) {
      ids.push(member.id);
      names.push(member.name);
    }
  }
  return { ids, names };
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

function normaliseTitle(title: string): string {
  return title.trim().toLowerCase().replace(/\s+/g, " ");
}

/** Whether a not-cancelled event with the same normalised title already starts on `day`
 * (family-local). Queried directly rather than from the prompt's 21-day window, because
 * school emails often mention dates months ahead. */
async function isDuplicateEvent(env: ResolveEnv, title: string, day: DateTime): Promise<boolean> {
  const occurrences = await listFamilyEventsInRange(env.ctx.familyGroupId, day.toJSDate(), day.endOf("day").toJSDate());
  const key = normaliseTitle(title);
  return occurrences.some(
    (o) => normaliseTitle(o.title) === key && DateTime.fromJSDate(o.startAt, { zone: env.timezone }).hasSame(day, "day")
  );
}

async function resolveAddEvent(env: ResolveEnv, input: ToolInput<"add_event">): Promise<Resolution> {
  const { timezone } = env;
  const warnings: ResolveWarning[] = [];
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

  const repeat = input.repeat ?? "none";
  if (input.repeat_until && repeat === "none") throw new UserFacingError("How often should it repeat?");
  if (repeat !== "none" && lastDay > start) {
    throw new UserFacingError("I can't repeat an event that spans several days. Please add it from the calendar instead.");
  }
  const untilDay = repeat !== "none" && input.repeat_until ? localDay(input.repeat_until, timezone) : null;
  if (untilDay && untilDay < start.startOf("day")) {
    throw new UserFacingError("The repeat end date is before the first date. Which dates did you mean?");
  }
  // Same as the web editor (lib/calendar.ts#createCalendarEvent): recurrenceEndDate is the
  // family-local last day, which buildRRule turns into UNTIL at the end of that day.
  const rrule = buildRRule(repeat, start.toJSDate(), timezone, untilDay ? untilDay.toJSDate() : null);

  const cutoff = allDay ? todayLocal(env) : DateTime.fromJSDate(env.now);
  if (start < cutoff) {
    problem(env, warnings, "past", `${start.toFormat("ccc d LLL")} is in the past. Which date did you mean?`);
  }

  const { ids: participantIds, names } = resolveMembers(env, await loadRoster(env), input.participant_names ?? []);

  const title = input.title.trim();
  const location = input.location?.trim() || null;
  const notes = input.notes?.trim() || null;
  const duplicate = await isDuplicateEvent(env, title, start.startOf("day"));
  if (duplicate) warnings.push({ code: "duplicate", text: "Looks like this is already on the calendar", blocking: false });

  const who = names.length ? ` (${names.join(", ")})` : "";
  let summary: string;
  if (repeat !== "none") {
    const every =
      repeat === "daily"
        ? "every day"
        : repeat === "weekly"
          ? `every ${start.toFormat("cccc")}`
          : `every month on the ${ordinal(start.day)}`;
    const time = allDay ? ", all day" : ` at ${start.toFormat("HH:mm")}`;
    const until = untilDay ? ` until ${untilDay.toFormat("ccc d LLL")}` : "";
    summary = `Add ${title}${who} ${every}${time}, from ${start.toFormat("ccc d LLL")}${until}`;
  } else {
    const when = !allDay
      ? start.toFormat("ccc d LLL 'at' HH:mm")
      : lastDay > start
        ? `${start.toFormat("ccc d LLL")} to ${lastDay.toFormat("ccc d LLL")} (all day)`
        : `${start.toFormat("ccc d LLL")} (all day)`;
    summary = `Add ${title}${who} ${lastDay > start ? "from" : "on"} ${when}`;
  }
  if (location) summary += ` · ${location}`;
  if (notes) summary += ` · ${truncate(notes, 80)}`;
  if (duplicate && env.mode !== "review") summary += " (looks like a duplicate)";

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
          location,
          rrule,
          notes,
        },
        summary,
        warnings,
      },
    ],
    notes: [],
  };
}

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
          warnings: [],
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
        warnings: [],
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
          warnings: [],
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
        warnings: [],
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
  const review = env.mode === "review";
  const [existing, pantry] = await Promise.all([currentShoppingItems(env), loadPantry(env.ctx.familyGroupId)]);
  const onList = new Set(existing.filter((i) => !i.checked).map((i) => normalizeItemName(i.name)));
  const seen = new Set<string>();
  const items: { name: string; category: "GROCERIES" | "OTHER" }[] = [];
  const warnings: ResolveWarning[] = [];
  const already: string[] = [];
  for (const item of input.items) {
    const name = capitalize(item.name.trim());
    const key = normalizeItemName(name);
    if (seen.has(key)) continue;
    seen.add(key);
    if (onList.has(key)) {
      // Messaging channels skip what's already on the list (with a note); the web review
      // screen keeps it as an unticked draft instead.
      if (!review) {
        already.push(name);
        continue;
      }
      warnings.push({ code: "on_list", text: `${name} is already on the list`, blocking: false });
    }
    if (matchPantry(name, pantry)) {
      warnings.push({ code: "pantry", text: `${name}: you always have this`, blocking: false });
    }
    items.push({ name, category: item.category ?? "GROCERIES" });
  }
  const recipe = input.from_recipe?.trim();
  return {
    proposals: items.length
      ? [
          {
            op: { type: "add_shopping_items", items },
            summary: `Add ${items.map((i) => i.name).join(", ")} to the shopping list${recipe ? ` (from ${recipe})` : ""}`,
            warnings,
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
        warnings: [],
      },
    ],
    notes: [],
  };
}

// ---------------------------------------------------------------------------------------
// To-dos (docs/ASSISTANT_WEB.md §5.4): no member_names = every active adult, one shared to-do.
// ---------------------------------------------------------------------------------------

async function resolveAddTodo(env: ResolveEnv, input: ToolInput<"add_todo">): Promise<Resolution> {
  const warnings: ResolveWarning[] = [];
  const roster = await loadRoster(env);
  let { ids, names } = resolveMembers(env, roster, input.member_names ?? []);
  if (ids.length === 0) {
    const adults = roster.filter((m) => m.role === "ADULT");
    ids = adults.map((m) => m.id);
    names = adults.map((m) => m.name);
    if (ids.length === 0) problem(env, warnings, "needs_member", "Who is this to-do for?");
  }

  let dueText = "";
  if (input.due_date) {
    const due = localDay(input.due_date, env.timezone);
    if (due < todayLocal(env)) {
      problem(env, warnings, "past", `${due.toFormat("ccc d LLL")} has already passed. When is it due?`);
    }
    dueText = ` (due ${due.toFormat("ccc d LLL")})`;
  }

  const text = tidy(input.text);
  const priority = input.priority ?? false;
  return {
    proposals: [
      {
        op: { type: "add_todo", text, memberIds: ids, dueDate: input.due_date ?? null, priority },
        summary: `Add to-do${names.length ? ` for ${joinNames(names)}` : ""}: ${text}${dueText}${priority ? " (priority)" : ""}`,
        warnings,
      },
    ],
    notes: [],
  };
}

// ---------------------------------------------------------------------------------------
// Packing rules and extras (docs/ASSISTANT_WEB.md §5.1-5.2, §7.2)
// ---------------------------------------------------------------------------------------

const DAY_ABBREVIATIONS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const KIND_ORDER = ["BRING", "WEAR", "DO"] as const;
type PackingKindName = (typeof KIND_ORDER)[number];

async function loadRule(env: ResolveEnv, where: { id: number } | { name: string }) {
  return prisma.packingRule.findFirst({
    where: {
      familyGroupId: env.ctx.familyGroupId,
      ...("id" in where ? { id: where.id } : { name: { equals: where.name, mode: "insensitive" as const } }),
    },
    include: { items: { orderBy: { order: "asc" } }, members: true },
  });
}

type PackingItem = { text: string; kind: PackingKindName };

/** Tidied and de-duplicated per kind, case-insensitively, keeping the first spelling. */
function packingItems(groups: Partial<Record<PackingKindName, string[]>>): PackingItem[] {
  const seen = new Set<string>();
  const out: PackingItem[] = [];
  for (const kind of KIND_ORDER) {
    for (const raw of groups[kind] ?? []) {
      const text = tidy(raw);
      const key = `${kind}:${text.toLowerCase()}`;
      if (!text || seen.has(key)) continue;
      seen.add(key);
      out.push({ text, kind });
    }
  }
  return out;
}

/** "bring towel, goggles; wear swim kit under uniform; do sign reading record". */
function describeItems(items: PackingItem[]): string {
  return KIND_ORDER.map((kind) => {
    const texts = items.filter((i) => i.kind === kind).map((i) => lowerFirst(i.text));
    return texts.length ? `${kind.toLowerCase()} ${texts.join(", ")}` : "";
  })
    .filter(Boolean)
    .join("; ");
}

function itemKey(item: PackingItem): string {
  return `${item.kind}:${item.text.toLowerCase()}`;
}

function diffItemLabel(item: PackingItem): string {
  const text = lowerFirst(item.text);
  return item.kind === "WEAR" ? `wear ${text}` : item.kind === "DO" ? `${text} (to do)` : text;
}

/** When a rule applies, for summaries: "on Swimming days", "every Mon, Tue (School day)". */
function describeWhen(rule: Pick<PackingRuleSnapshot, "name" | "trigger" | "matchKeywords" | "daysOfWeek">): string {
  if (rule.trigger === "WEEKDAYS") {
    return `every ${rule.daysOfWeek.map((d) => DAY_ABBREVIATIONS[d]).join(", ")} (${rule.name})`;
  }
  const keywords = rule.matchKeywords.filter((k) => k.toLowerCase() !== rule.name.toLowerCase());
  return `on ${rule.name} days${keywords.length ? ` (events matching ${rule.matchKeywords.map((k) => `"${k}"`).join(", ")})` : ""}`;
}

function sameNumbers(a: number[], b: number[]): boolean {
  const x = [...a].sort((p, q) => p - q);
  const y = [...b].sort((p, q) => p - q);
  return x.length === y.length && x.every((v, i) => v === y[i]);
}

function sameWords(a: string[], b: string[]): boolean {
  const x = a.map((s) => s.toLowerCase()).sort();
  const y = b.map((s) => s.toLowerCase()).sort();
  return x.length === y.length && x.every((v, i) => v === y[i]);
}

async function resolveSavePackingRule(env: ResolveEnv, input: ToolInput<"save_packing_rule">): Promise<Resolution> {
  const warnings: ResolveWarning[] = [];
  const name = input.name.trim().replace(/\s+/g, " ");
  const items = packingItems({ BRING: input.bring, WEAR: input.wear, DO: input.do });
  if (items.length === 0) throw new UserFacingError(`What should be on the ${name} packing list?`);

  // An explicit rule_id, or an existing rule with the same name, makes this an update.
  const existing = input.rule_id ? await loadRule(env, { id: input.rule_id }) : await loadRule(env, { name });
  if (input.rule_id && !existing) throw new UserFacingError("I couldn't find that packing rule.");
  if (existing && existing.name.toLowerCase() !== name.toLowerCase()) {
    const clash = await loadRule(env, { name });
    if (clash && clash.id !== existing.id) throw new UserFacingError(`There's already a packing rule called ${clash.name}.`);
  }

  const roster = await loadRoster(env);
  const members =
    input.member_names !== undefined
      ? resolveMembers(env, roster, input.member_names)
      : existing
        ? {
            ids: existing.members.map((m) => m.familyMemberId),
            names: existing.members.map((m) => roster.find((r) => r.id === m.familyMemberId)?.name ?? "someone"),
          }
        : { ids: [], names: [] };

  let trigger: Pick<PackingRuleSnapshot, "trigger" | "matchKeywords" | "daysOfWeek">;
  if (input.trigger.type === "event") {
    const given = (input.trigger.keywords ?? []).map((k) => k.trim()).filter(Boolean);
    const keep = existing?.trigger === "EVENT" && input.trigger.keywords === undefined ? existing.matchKeywords : [];
    trigger = { trigger: "EVENT", matchKeywords: given.length ? given : keep.length ? keep : [name], daysOfWeek: [] };
  } else {
    const days = Array.from(new Set(input.trigger.days.map((d) => WEEKDAY_NAMES.indexOf(d)))).sort((a, b) => a - b);
    if (days.length === 0) throw new UserFacingError(`Which days is the ${name} packing list for?`);
    trigger = { trigger: "WEEKDAYS", matchKeywords: [], daysOfWeek: days };
  }
  if (trigger.trigger === "WEEKDAYS" && members.ids.length === 0) {
    problem(env, warnings, "needs_member", `Who is the ${name} packing list for?`);
  }

  const rule: PackingRuleSnapshot = {
    // A case-only difference keeps the stored spelling rather than "renaming" it.
    name: existing && existing.name.toLowerCase() === name.toLowerCase() ? existing.name : name,
    ...trigger,
    memberIds: members.ids,
    items,
    activeDuringHoliday: existing?.activeDuringHoliday ?? false,
    reminderLeadMinutes: existing?.reminderLeadMinutes ?? null,
    active: true,
  };

  if (!existing) {
    const when = describeWhen(rule);
    const summary = members.names.length
      ? `Remember for ${joinNames(members.names)}, ${when}: ${describeItems(items)}`
      : `Remember ${when} (for whoever the event is for): ${describeItems(items)}`;
    return { proposals: [{ op: { type: "create_packing_rule", rule }, summary, warnings }], notes: [] };
  }

  // Update: a full replace, summarised as a diff against what's stored.
  const before: PackingItem[] = existing.items.map((i) => ({ text: i.text, kind: i.kind }));
  const beforeKeys = new Set(before.map(itemKey));
  const afterKeys = new Set(items.map(itemKey));
  const changes = [
    ...items.filter((i) => !beforeKeys.has(itemKey(i))).map((i) => `+ ${diffItemLabel(i)}`),
    ...before.filter((i) => !afterKeys.has(itemKey(i))).map((i) => `− ${diffItemLabel(i)}`),
  ];
  if (existing.name !== rule.name) changes.push(`renamed to ${rule.name}`);
  if (!sameNumbers(existing.members.map((m) => m.familyMemberId), members.ids)) {
    changes.push(members.names.length ? `now for ${joinNames(members.names)}` : "now for whoever the event is for");
  }
  if (
    existing.trigger !== rule.trigger ||
    !sameNumbers(existing.daysOfWeek, rule.daysOfWeek) ||
    (rule.trigger === "EVENT" && !sameWords(existing.matchKeywords, rule.matchKeywords))
  ) {
    changes.push(`now ${describeWhen(rule)}`);
  }
  if (!existing.active) changes.push("turned back on");
  if (changes.length === 0) throw new UserFacingError(`The ${existing.name} packing rule already says that.`);

  return {
    proposals: [
      {
        op: { type: "replace_packing_rule", ruleId: existing.id, rule },
        summary: `Update packing rule ${existing.name}: ${changes.join(", ")}`,
        warnings,
      },
    ],
    notes: [],
  };
}

async function resolveDeletePackingRule(env: ResolveEnv, input: ToolInput<"delete_packing_rule">): Promise<Resolution> {
  const rule = await loadRule(env, { id: input.rule_id });
  if (!rule) throw new UserFacingError("I couldn't find that packing rule.");
  const items = describeItems(rule.items.map((i) => ({ text: i.text, kind: i.kind })));
  return {
    proposals: [
      {
        op: { type: "delete_packing_rule", ruleId: rule.id },
        summary: `Delete the ${rule.name} packing rule${items ? ` (${items})` : ""}`,
        warnings: [],
      },
    ],
    notes: [],
  };
}

async function resolveAddPackingExtras(env: ResolveEnv, input: ToolInput<"add_packing_extras">): Promise<Resolution> {
  const warnings: ResolveWarning[] = [];
  const day = localDay(input.date, env.timezone);
  const dayText = day.toFormat("ccc d LLL");
  if (day < todayLocal(env)) problem(env, warnings, "past", `${dayText} has already passed. Which date did you mean?`);

  const { ids, names } = resolveMembers(env, await loadRoster(env), input.member_names ?? []);
  if (ids.length === 0) problem(env, warnings, "needs_member", `Who needs these on ${dayText}?`);

  const event = input.event_id ? await loadEvent(env, input.event_id) : null;
  const items = packingItems({
    BRING: input.items.filter((i) => i.kind === "bring").map((i) => i.text),
    WEAR: input.items.filter((i) => i.kind === "wear").map((i) => i.text),
    DO: input.items.filter((i) => i.kind === "do").map((i) => i.text),
  });

  return {
    proposals: [
      {
        op: { type: "add_packing_extras", date: day.toISODate()!, memberIds: ids, items, eventId: event?.id ?? null },
        summary: `Pack${names.length ? ` for ${joinNames(names)}` : ""} on ${dayText}${
          event ? ` (${event.title})` : ""
        }: ${describeItems(items)}`,
        warnings,
      },
    ],
    notes: [],
  };
}

// ---------------------------------------------------------------------------------------
// Household facts (docs/ASSISTANT_WEB.md §5.3)
// ---------------------------------------------------------------------------------------

async function resolveRemember(env: ResolveEnv, input: ToolInput<"remember">): Promise<Resolution> {
  const warnings: ResolveWarning[] = [];
  const category = input.category.toUpperCase() as "PERSON" | "PLACE" | "PANTRY" | "PREFERENCE" | "GENERAL";
  const text = category === "PANTRY" ? capitalize(input.text.trim().replace(/\s+/g, " ")) : tidy(input.text);
  const member = input.member_name ? resolveMembers(env, await loadRoster(env), [input.member_name]) : null;

  const existing = await prisma.assistantMemory.findMany({
    where: { familyGroupId: env.ctx.familyGroupId },
    select: { text: true },
  });
  const key = text.toLowerCase();
  if (existing.some((m) => m.text.trim().replace(/\s+/g, " ").toLowerCase() === key)) {
    if (env.mode !== "review") return { proposals: [], notes: ["I already remember that."] };
    warnings.push({ code: "duplicate", text: "Already remembered", blocking: false });
  }

  const summary =
    category === "PANTRY"
      ? `Remember you always have ${lowerFirst(text)}`
      : member
        ? `Remember about ${member.names[0]}: ${text}`
        : `Remember: ${text}`;
  return {
    proposals: [
      {
        op: { type: "add_memory", text, category, memberId: member?.ids[0] ?? null },
        summary,
        warnings,
      },
    ],
    notes: [],
  };
}

async function resolveForget(env: ResolveEnv, input: ToolInput<"forget">): Promise<Resolution> {
  const memory = await prisma.assistantMemory.findFirst({
    where: { id: input.memory_id, familyGroupId: env.ctx.familyGroupId },
  });
  if (!memory) throw new UserFacingError("I couldn't find that household fact.");
  return {
    proposals: [{ op: { type: "delete_memory", memoryId: memory.id }, summary: `Forget "${memory.text}"`, warnings: [] }],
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
    case "add_todo":
      return resolveAddTodo(env, call.input);
    case "save_packing_rule":
      return resolveSavePackingRule(env, call.input);
    case "delete_packing_rule":
      return resolveDeletePackingRule(env, call.input);
    case "add_packing_extras":
      return resolveAddPackingExtras(env, call.input);
    case "remember":
      return resolveRemember(env, call.input);
    case "forget":
      return resolveForget(env, call.input);
    default:
      return { proposals: [], notes: [] };
  }
}

// ---------------------------------------------------------------------------------------
// Web drafts (docs/ASSISTANT_WEB.md §8.1)
// ---------------------------------------------------------------------------------------

/**
 * One reviewable draft. `call` is what the client edits and sends back to apply (D3) -- for
 * add_shopping_items it's a single-item call (see splitShoppingCall), so each ingredient is
 * its own tickable row. `proposals` is what apply would run if it re-resolved `call`
 * unchanged (usually exactly one; empty when the call failed to resolve). `warnings` are the
 * proposals' warnings, or a single blocking `invalid` warning carrying the UserFacingError
 * message. `summary` is built from the resolved ops (never the model's prose), or a plain
 * description of the call when it couldn't be resolved.
 */
export type ToolPreview = {
  call: ToolCall;
  summary: string;
  proposals: Proposal[];
  warnings: ResolveWarning[];
  notes: string[];
};

/** One add_shopping_items call per distinct item (case/plural-insensitive), keeping from_recipe. */
export function splitShoppingCall(call: Extract<ToolCall, { name: "add_shopping_items" }>): ToolCall[] {
  const seen = new Set<string>();
  const out: ToolCall[] = [];
  for (const item of call.input.items) {
    const key = normalizeItemName(item.name);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      name: "add_shopping_items",
      input: { items: [item], ...(call.input.from_recipe ? { from_recipe: call.input.from_recipe } : {}) },
    });
  }
  return out;
}

/** A plain label for a call that couldn't be resolved, so the draft still says what it was. */
function describeCall(call: ToolCall): string {
  switch (call.name) {
    case "add_event":
      return `Add ${call.input.title} on ${call.input.date}`;
    case "cancel_event":
      return `Cancel event ${call.input.event_id}`;
    case "move_event":
      return `Move event ${call.input.event_id}`;
    case "add_shopping_items":
      return `Add ${call.input.items.map((i) => i.name).join(", ")} to the shopping list`;
    case "remove_shopping_items":
      return "Remove items from the shopping list";
    case "add_todo":
      return `Add to-do: ${call.input.text}`;
    case "save_packing_rule":
      return `Packing rule ${call.input.name}`;
    case "delete_packing_rule":
      return `Delete packing rule ${call.input.rule_id}`;
    case "add_packing_extras":
      return `Packing for ${call.input.date}`;
    case "remember":
      return `Remember: ${call.input.text}`;
    case "forget":
      return `Forget household fact ${call.input.memory_id}`;
    default:
      return call.name;
  }
}

/**
 * resolveToolCall in "review" mode for the web review screen: never throws a
 * UserFacingError, so one bad item doesn't hide the rest. Returns [] for non-mutating tools,
 * one ToolPreview per item for add_shopping_items, and exactly one otherwise. The apply step
 * should re-resolve each (possibly edited) `call` with `resolveToolCall({ ...env, mode:
 * "review" }, call)` and refuse the batch if any proposal `hasBlockingWarning`.
 */
export async function previewToolCall(env: ResolveEnv, call: ToolCall): Promise<ToolPreview[]> {
  if (!MUTATING_TOOLS.has(call.name)) return [];
  const calls = call.name === "add_shopping_items" ? splitShoppingCall(call) : [call];
  const reviewEnv: ResolveEnv = { ...env, mode: "review" };
  const previews: ToolPreview[] = [];
  for (const one of calls) {
    try {
      const { proposals, notes } = await resolveToolCall(reviewEnv, one);
      previews.push({
        call: one,
        summary: proposals.map((p) => p.summary).join("; ") || notes.join(" ") || describeCall(one),
        proposals,
        warnings: proposals.flatMap((p) => p.warnings),
        notes,
      });
    } catch (error) {
      if (!(error instanceof UserFacingError)) throw error;
      previews.push({
        call: one,
        summary: describeCall(one),
        proposals: [],
        warnings: [{ code: "invalid", text: error.message, blocking: true }],
        notes: [],
      });
    }
  }
  return previews;
}

/** True if any proposal must not be executed as-is (see ResolveWarning). */
export function hasBlockingWarning(proposals: Pick<Proposal, "warnings">[]): boolean {
  return proposals.some((p) => p.warnings.some((w) => w.blocking));
}
