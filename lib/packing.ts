import { DateTime } from "luxon";
import {
  Prisma,
  type AssistantSource,
  type PackingExtra,
  type PackingItemKind,
  type PackingRule,
  type PackingRuleItem,
  type PackingRuleMember,
  type PackingTrigger,
} from "@prisma/client";
import type { z } from "zod";
import { prisma } from "@/lib/prisma";
import type { FamilyContext } from "@/lib/authz";
import { ApiError } from "@/lib/api-errors";
import { publishDomainEvent } from "@/lib/realtime";
import { listFamilyEventsInRange, type CalendarOccurrence } from "@/lib/calendar";
import type { packingExtraCreateSchema, packingRuleSchema } from "@/lib/schemas";

/**
 * Packing lists (docs/ASSISTANT_WEB.md §6): what each family member needs to bring, wear and
 * do on a given day, computed on read from standing PackingRules, that day's calendar
 * occurrences and one-off PackingExtras -- nothing is generated or stored (D6), so rule edits
 * show up immediately. buildPackingList and formatPackingMessage are pure (no DB, no clock)
 * and unit-tested in lib/packing.test.ts, like lib/specialOccasions.ts#computeOccasionFields;
 * getPackingList is the thin loader around them.
 */

type PackingRuleInput = z.infer<typeof packingRuleSchema>;
type PackingExtraInput = z.infer<typeof packingExtraCreateSchema>;

export type PackingKind = PackingItemKind;

export type PackingSource =
  | { type: "rule"; ruleId: number; ruleName: string; eventId?: number }
  | { type: "extra"; extraId: number; eventId?: number }
  /** CalendarEvent.kitSuggestion: an unconfirmed LLM guess, shown only for events no rule matches. */
  | { type: "suggestion"; eventId: number; eventTitle: string };

export type PackingLine = { text: string; kind: PackingKind; sources: PackingSource[] };

export type MemberPackingList = {
  memberId: number;
  name: string;
  bring: PackingLine[];
  wear: PackingLine[];
  do: PackingLine[];
  /** Why this member has a list today: matched event titles and weekday rule names. */
  reasons: string[];
  /** This member's events with no matching rule -- the "add a packing list?" prompts (§6.3). */
  eventsWithoutRules: { eventId: number; title: string }[];
};

export type PackingList = {
  /** YYYY-MM-DD, family-local. */
  date: string;
  members: MemberPackingList[];
  /**
   * Household events (no participants) matched by a rule that has no members either, so
   * nobody can be targeted (last row of the §6.1 targeting table). Kept at list level
   * because there's no member to hang them on; the UI hints "say who it's for".
   */
  unassignedEvents: { eventId: number; title: string; ruleIds: number[] }[];
};

export type PackingRuleWithRelations = PackingRule & {
  items: PackingRuleItem[];
  members: PackingRuleMember[];
};

/** The parts of a rule buildPackingList and matching read -- a structural subset of
 * PackingRuleWithRelations so tests can pass plain objects. */
export type PackingRuleLike = Pick<
  PackingRule,
  "id" | "name" | "trigger" | "matchKeywords" | "daysOfWeek" | "activeDuringHoliday" | "active"
> & {
  items: Pick<PackingRuleItem, "text" | "kind" | "order">[];
  members: Pick<PackingRuleMember, "familyMemberId">[];
};

export type PackingOccurrence = Pick<CalendarOccurrence, "eventId" | "title" | "startAt"> & {
  participants: { id: number; name: string }[];
};

export type PackingExtraLike = Pick<PackingExtra, "id" | "familyMemberId" | "text" | "kind" | "eventId">;

// ---------------------------------------------------------------------------------------
// Keyword matching (moved here from lib/assistant/kit.ts#matchKitRule, generalised to
// several keywords per rule).
// ---------------------------------------------------------------------------------------

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Whether `keyword` appears in `title` as a whole word/phrase, case-insensitively ("PE"
 * matches "Sam PE day" but not "Recipe club"). */
export function titleMatchesKeyword(title: string, keyword: string): boolean {
  const trimmed = keyword.trim();
  if (!trimmed) return false;
  const pattern = new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRegExp(trimmed)}([^\\p{L}\\p{N}]|$)`, "iu");
  return pattern.test(title);
}

/** An EVENT rule's keywords; a rule saved without any matches on its own name. */
export function ruleKeywords(rule: Pick<PackingRule, "name" | "matchKeywords">): string[] {
  const keywords = rule.matchKeywords.map((k) => k.trim()).filter(Boolean);
  return keywords.length ? keywords : [rule.name];
}

/** Every active EVENT rule matching the title, in the order given (callers pass id order). */
export function matchPackingRules<T extends PackingRuleLike>(title: string, rules: T[]): T[] {
  return rules.filter(
    (rule) =>
      rule.active &&
      rule.trigger === "EVENT" &&
      ruleKeywords(rule).some((keyword) => titleMatchesKeyword(title, keyword))
  );
}

/**
 * Who an EVENT rule applies to for one occurrence (docs/ASSISTANT_WEB.md §6.1 table): the
 * event's participants if the rule has no members, the overlap if both are set, the rule's
 * members for a household event, and nobody when neither says.
 */
export function ruleTargets(ruleMemberIds: number[], participantIds: number[]): number[] {
  if (ruleMemberIds.length === 0) return participantIds;
  if (participantIds.length === 0) return ruleMemberIds;
  const participants = new Set(participantIds);
  return ruleMemberIds.filter((id) => participants.has(id));
}

/** JS Date#getDay() convention (0=Sunday), same as RoutineSchedule/ChoreSchedule. */
function dayOfWeek(date: string): number {
  return DateTime.fromISO(date).weekday % 7;
}

/** Splits a cached kitSuggestion ("towel, goggles") into lines. */
function suggestionItems(suggestion: string): string[] {
  return suggestion
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

// ---------------------------------------------------------------------------------------
// buildPackingList (pure)
// ---------------------------------------------------------------------------------------

type MemberAccumulator = {
  memberId: number;
  name: string;
  lines: Map<string, PackingLine>; // key: kind + lowercased text
  reasons: string[];
  eventsWithoutRules: { eventId: number; title: string }[];
};

export type BuildPackingListInput = {
  date: string;
  /** Active roster members, in display order. Anyone not here is never targeted. */
  members: { id: number; name: string; role: "ADULT" | "CHILD" }[];
  rules: PackingRuleLike[];
  /** That local day's occurrences, already minus cancelled/excluded ones. */
  occurrences: PackingOccurrence[];
  /** That day's extras. */
  extras: PackingExtraLike[];
  holidayMode: boolean;
  /** eventId -> CalendarEvent.kitSuggestion (non-empty only). */
  suggestions: Map<number, string>;
};

/**
 * Pure: no DB, no clock (docs/ASSISTANT_WEB.md §6.1). Lines are de-duplicated per member and
 * kind case-insensitively by text, keeping the first spelling and merging `sources`. Order is
 * weekday rules, then events by start time, then extras. Members with nothing are omitted, so
 * adults only appear when something targets them; "events without rules" prompts are only
 * raised for children, otherwise every adult appointment would ask for a packing list.
 */
export function buildPackingList(input: BuildPackingListInput): PackingList {
  const accumulators = new Map<number, MemberAccumulator>();
  const roles = new Map(input.members.map((m) => [m.id, m.role]));
  for (const member of input.members) {
    accumulators.set(member.id, {
      memberId: member.id,
      name: member.name,
      lines: new Map(),
      reasons: [],
      eventsWithoutRules: [],
    });
  }

  const addReason = (acc: MemberAccumulator, reason: string) => {
    if (!acc.reasons.includes(reason)) acc.reasons.push(reason);
  };
  const addLine = (memberId: number, text: string, kind: PackingKind, source: PackingSource, reason?: string) => {
    const acc = accumulators.get(memberId);
    const trimmed = text.trim();
    if (!acc || !trimmed) return;
    const key = `${kind}:${trimmed.toLowerCase()}`;
    const existing = acc.lines.get(key);
    if (existing) existing.sources.push(source);
    else acc.lines.set(key, { text: trimmed, kind, sources: [source] });
    if (reason) addReason(acc, reason);
  };
  const sortedItems = (rule: PackingRuleLike) => [...rule.items].sort((a, b) => a.order - b.order);

  // 1. Baseline weekday rules ("every school day: book bag, water bottle").
  const weekday = dayOfWeek(input.date);
  for (const rule of input.rules) {
    if (!rule.active || rule.trigger !== "WEEKDAYS") continue;
    if (!rule.daysOfWeek.includes(weekday)) continue;
    if (input.holidayMode && !rule.activeDuringHoliday) continue;
    for (const { familyMemberId } of rule.members) {
      for (const item of sortedItems(rule)) {
        addLine(familyMemberId, item.text, item.kind, { type: "rule", ruleId: rule.id, ruleName: rule.name }, rule.name);
      }
    }
  }

  // Which members already have a one-off extra linked to an event: that event isn't
  // "without a packing list" for them.
  const extraEventMembers = new Set(
    input.extras.filter((e) => e.eventId != null).map((e) => `${e.eventId}:${e.familyMemberId}`)
  );

  // 2. Events: every matching rule applies; unmatched events become prompts/suggestions.
  const unassignedEvents: PackingList["unassignedEvents"] = [];
  const occurrences = [...input.occurrences].sort((a, b) => a.startAt.getTime() - b.startAt.getTime());
  for (const occurrence of occurrences) {
    const participantIds = occurrence.participants.map((p) => p.id);
    const matched = matchPackingRules(occurrence.title, input.rules);

    if (matched.length === 0) {
      const suggestion = input.suggestions.get(occurrence.eventId);
      for (const memberId of participantIds) {
        const acc = accumulators.get(memberId);
        if (!acc || roles.get(memberId) !== "CHILD") continue;
        if (extraEventMembers.has(`${occurrence.eventId}:${memberId}`)) continue;
        if (!acc.eventsWithoutRules.some((e) => e.eventId === occurrence.eventId)) {
          acc.eventsWithoutRules.push({ eventId: occurrence.eventId, title: occurrence.title });
        }
        for (const text of suggestion ? suggestionItems(suggestion) : []) {
          addLine(
            memberId,
            text,
            "BRING",
            { type: "suggestion", eventId: occurrence.eventId, eventTitle: occurrence.title },
            occurrence.title
          );
        }
      }
      continue;
    }

    const untargeted: number[] = [];
    for (const rule of matched) {
      const targets = ruleTargets(
        rule.members.map((m) => m.familyMemberId),
        participantIds
      );
      if (targets.length === 0 && rule.members.length === 0 && participantIds.length === 0) {
        untargeted.push(rule.id);
        continue;
      }
      for (const memberId of targets) {
        for (const item of sortedItems(rule)) {
          addLine(
            memberId,
            item.text,
            item.kind,
            { type: "rule", ruleId: rule.id, ruleName: rule.name, eventId: occurrence.eventId },
            occurrence.title
          );
        }
      }
    }
    if (untargeted.length && !unassignedEvents.some((e) => e.eventId === occurrence.eventId)) {
      unassignedEvents.push({ eventId: occurrence.eventId, title: occurrence.title, ruleIds: untargeted });
    }
  }

  // 3. One-off extras.
  const titles = new Map(input.occurrences.map((o) => [o.eventId, o.title]));
  for (const extra of input.extras) {
    const source: PackingSource =
      extra.eventId != null ? { type: "extra", extraId: extra.id, eventId: extra.eventId } : { type: "extra", extraId: extra.id };
    addLine(extra.familyMemberId, extra.text, extra.kind, source, extra.eventId != null ? titles.get(extra.eventId) : undefined);
  }

  const members: MemberPackingList[] = [];
  for (const acc of Array.from(accumulators.values())) {
    const lines = Array.from(acc.lines.values());
    if (lines.length === 0 && acc.eventsWithoutRules.length === 0) continue;
    members.push({
      memberId: acc.memberId,
      name: acc.name,
      bring: lines.filter((l) => l.kind === "BRING"),
      wear: lines.filter((l) => l.kind === "WEAR"),
      do: lines.filter((l) => l.kind === "DO"),
      reasons: acc.reasons,
      eventsWithoutRules: acc.eventsWithoutRules,
    });
  }
  return { date: input.date, members, unassignedEvents };
}

// ---------------------------------------------------------------------------------------
// Loader
// ---------------------------------------------------------------------------------------

const ruleInclude = {
  items: { orderBy: { order: "asc" as const } },
  members: true,
} as const;

/** A family's rules in id order (so "first matching rule" is stable), active only unless asked. */
export function loadPackingRules(
  familyGroupId: number,
  options: { includeInactive?: boolean } = {}
): Promise<PackingRuleWithRelations[]> {
  return prisma.packingRule.findMany({
    where: { familyGroupId, ...(options.includeInactive ? {} : { active: true }) },
    include: ruleInclude,
    orderBy: { id: "asc" },
  });
}

/** Family-local midnight of a YYYY-MM-DD date -- how PackingExtra.date is stored, the same
 * convention as ChoreOccurrence.date (lib/chores.ts#familyLocalDay). */
function familyLocalDay(date: string, timezone: string): DateTime {
  const day = DateTime.fromISO(date, { zone: timezone }).startOf("day");
  if (!day.isValid) throw new ApiError(400, "Invalid date");
  return day;
}

/** Pure: the calendar date (YYYY-MM-DD) it is right now in `timezone`. */
export function todayInZone(timezone: string, now: Date = new Date()): string {
  return DateTime.fromJSDate(now, { zone: timezone }).toISODate()!;
}

/** Today's date in the family's timezone -- the default for /api/packing and the preview. */
export async function familyToday(familyGroupId: number, now: Date = new Date()): Promise<string> {
  const family = await prisma.familyGroup.findUniqueOrThrow({
    where: { id: familyGroupId },
    select: { timezone: true },
  });
  return todayInZone(family.timezone, now);
}

/** The packing list for a family-local date (docs/ASSISTANT_WEB.md §6.1). */
export async function getPackingList(familyGroupId: number, date: string): Promise<PackingList> {
  return (await loadPackingDay(familyGroupId, date)).list;
}

/**
 * The evening ("pack tonight", sent the night before `date`) or morning message for `date`,
 * with that day's events as the summary -- exactly what the scheduled messages will send, so
 * /packing's "Preview messages" panel lets rules be checked first (§6.4).
 */
export async function getPackingPreview(
  familyGroupId: number,
  date: string,
  mode: PackingMessageMode
): Promise<string> {
  const { list, occurrences, timezone } = await loadPackingDay(familyGroupId, date);
  return formatPackingMessage(list, mode, { daySummary: occurrences, timezone });
}

async function loadPackingDay(
  familyGroupId: number,
  date: string
): Promise<{ list: PackingList; occurrences: CalendarOccurrence[]; timezone: string }> {
  const family = await prisma.familyGroup.findUniqueOrThrow({
    where: { id: familyGroupId },
    select: { timezone: true, holidayMode: true },
  });
  const dayStart = familyLocalDay(date, family.timezone);
  const dayEnd = dayStart.plus({ days: 1 });

  const [members, rules, occurrences, extras] = await Promise.all([
    prisma.familyMember.findMany({
      where: { familyGroupId, active: true },
      select: { id: true, name: true, role: true },
      orderBy: { createdAt: "asc" },
    }),
    loadPackingRules(familyGroupId),
    // Already drops cancelled events and excluded occurrences (lib/calendar.ts).
    listFamilyEventsInRange(familyGroupId, dayStart.toJSDate(), dayEnd.toJSDate()),
    prisma.packingExtra.findMany({
      where: { familyGroupId, date: dayStart.toJSDate() },
      orderBy: { id: "asc" },
    }),
  ]);

  // Only occurrences that actually overlap the day (the range query is inclusive at both ends).
  const onDay = occurrences.filter(
    (o) => o.endAt > dayStart.toJSDate() && o.startAt < dayEnd.toJSDate()
  );

  const eventIds = Array.from(new Set(onDay.map((o) => o.eventId)));
  const suggestionRows = eventIds.length
    ? await prisma.calendarEvent.findMany({
        where: { id: { in: eventIds }, familyGroupId },
        select: { id: true, kitSuggestion: true },
      })
    : [];
  const suggestions = new Map(
    suggestionRows.filter((r) => r.kitSuggestion).map((r) => [r.id, r.kitSuggestion as string])
  );

  const list = buildPackingList({
    date: dayStart.toISODate()!,
    members,
    rules,
    occurrences: onDay,
    extras,
    holidayMode: family.holidayMode,
    suggestions,
  });
  return { list, occurrences: onDay, timezone: family.timezone };
}

// ---------------------------------------------------------------------------------------
// Rule CRUD
// ---------------------------------------------------------------------------------------

export type PackingRuleDTO = {
  id: number;
  name: string;
  trigger: PackingTrigger;
  matchKeywords: string[];
  daysOfWeek: number[];
  activeDuringHoliday: boolean;
  reminderLeadMinutes: number | null;
  active: boolean;
  source: AssistantSource;
  memberIds: number[];
  items: { id: number; text: string; kind: PackingKind; order: number }[];
  createdAt: Date;
  updatedAt: Date;
};

export function toPackingRuleDTO(rule: PackingRuleWithRelations): PackingRuleDTO {
  return {
    id: rule.id,
    name: rule.name,
    trigger: rule.trigger,
    matchKeywords: rule.matchKeywords,
    daysOfWeek: rule.daysOfWeek,
    activeDuringHoliday: rule.activeDuringHoliday,
    reminderLeadMinutes: rule.reminderLeadMinutes,
    active: rule.active,
    source: rule.source,
    memberIds: rule.members.map((m) => m.familyMemberId),
    items: [...rule.items]
      .sort((a, b) => a.order - b.order)
      .map((item) => ({ id: item.id, text: item.text, kind: item.kind, order: item.order })),
    createdAt: rule.createdAt,
    updatedAt: rule.updatedAt,
  };
}

async function assertMembersInFamily(familyGroupId: number, memberIds: number[]): Promise<void> {
  if (memberIds.length === 0) return;
  const count = await prisma.familyMember.count({ where: { id: { in: memberIds }, familyGroupId } });
  if (count !== memberIds.length) throw new ApiError(400, "invalid family member");
}

/** Normalises trigger-specific fields so each rule only carries what its trigger uses. */
function ruleFields(input: PackingRuleInput) {
  const isEvent = input.trigger === "EVENT";
  return {
    name: input.name,
    trigger: input.trigger,
    matchKeywords: isEvent ? (input.matchKeywords.length ? input.matchKeywords : [input.name]) : [],
    daysOfWeek: isEvent ? [] : input.daysOfWeek,
    activeDuringHoliday: input.activeDuringHoliday,
    reminderLeadMinutes: input.reminderLeadMinutes,
    active: input.active,
  };
}

function itemRows(input: PackingRuleInput) {
  return input.items.map((item, order) => ({ text: item.text, kind: item.kind, order }));
}

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
}

const DUPLICATE_RULE = "a packing rule with that name already exists";

export async function listPackingRules(ctx: FamilyContext): Promise<PackingRuleDTO[]> {
  const rules = await loadPackingRules(ctx.familyGroupId, { includeInactive: true });
  return rules.map(toPackingRuleDTO);
}

export async function createPackingRule(
  ctx: FamilyContext,
  input: PackingRuleInput,
  options: { source?: AssistantSource } = {}
): Promise<PackingRuleDTO> {
  await assertMembersInFamily(ctx.familyGroupId, input.memberIds);
  try {
    const rule = await prisma.packingRule.create({
      data: {
        ...ruleFields(input),
        familyGroupId: ctx.familyGroupId,
        source: options.source ?? "MANUAL",
        createdByUserId: ctx.user.id,
        items: { create: itemRows(input) },
        members: { create: input.memberIds.map((familyMemberId) => ({ familyMemberId })) },
      },
      include: ruleInclude,
    });
    publishDomainEvent({ type: "PACKING_RULE_CREATED", familyGroupId: ctx.familyGroupId });
    return toPackingRuleDTO(rule);
  } catch (error) {
    if (isUniqueViolation(error)) throw new ApiError(409, DUPLICATE_RULE);
    throw error;
  }
}

/** Full replace of the rule, its items and its members (docs/ASSISTANT_WEB.md §5.1), so an
 * undo inverse is just a snapshot of the previous rule. */
export async function updatePackingRule(
  ctx: FamilyContext,
  id: number,
  input: PackingRuleInput
): Promise<PackingRuleDTO> {
  const existing = await prisma.packingRule.findFirst({ where: { id, familyGroupId: ctx.familyGroupId } });
  if (!existing) throw new ApiError(404, "not found");
  await assertMembersInFamily(ctx.familyGroupId, input.memberIds);

  try {
    const rule = await prisma.$transaction(async (tx) => {
      await tx.packingRuleItem.deleteMany({ where: { ruleId: id } });
      await tx.packingRuleMember.deleteMany({ where: { ruleId: id } });
      return tx.packingRule.update({
        where: { id },
        data: {
          ...ruleFields(input),
          items: { create: itemRows(input) },
          members: { create: input.memberIds.map((familyMemberId) => ({ familyMemberId })) },
        },
        include: ruleInclude,
      });
    });
    publishDomainEvent({ type: "PACKING_RULE_UPDATED", familyGroupId: ctx.familyGroupId });
    return toPackingRuleDTO(rule);
  } catch (error) {
    if (isUniqueViolation(error)) throw new ApiError(409, DUPLICATE_RULE);
    throw error;
  }
}

export async function deletePackingRule(ctx: FamilyContext, id: number): Promise<void> {
  const existing = await prisma.packingRule.findFirst({ where: { id, familyGroupId: ctx.familyGroupId } });
  if (!existing) throw new ApiError(404, "not found");
  await prisma.packingRule.delete({ where: { id } });
  publishDomainEvent({ type: "PACKING_RULE_DELETED", familyGroupId: ctx.familyGroupId });
}

// ---------------------------------------------------------------------------------------
// Extras CRUD
// ---------------------------------------------------------------------------------------

export type PackingExtraDTO = {
  id: number;
  familyMemberId: number;
  /** YYYY-MM-DD, family-local. */
  date: string;
  text: string;
  kind: PackingKind;
  eventId: number | null;
  source: AssistantSource;
};

function toPackingExtraDTO(extra: PackingExtra, timezone: string): PackingExtraDTO {
  return {
    id: extra.id,
    familyMemberId: extra.familyMemberId,
    date: DateTime.fromJSDate(extra.date, { zone: timezone }).toISODate()!,
    text: extra.text,
    kind: extra.kind,
    eventId: extra.eventId,
    source: extra.source,
  };
}

/** One row per member per item (docs/ASSISTANT_WEB.md §5.2), so each child's list stays
 * independent and can be edited separately. */
export async function createPackingExtras(
  ctx: FamilyContext,
  input: PackingExtraInput,
  options: { source?: AssistantSource } = {}
): Promise<PackingExtraDTO[]> {
  const family = await prisma.familyGroup.findUniqueOrThrow({
    where: { id: ctx.familyGroupId },
    select: { timezone: true },
  });
  await assertMembersInFamily(ctx.familyGroupId, input.familyMemberIds);
  if (input.eventId != null) {
    const event = await prisma.calendarEvent.count({ where: { id: input.eventId, familyGroupId: ctx.familyGroupId } });
    if (event === 0) throw new ApiError(400, "invalid event");
  }
  const date = familyLocalDay(input.date, family.timezone).toJSDate();

  const created = await prisma.$transaction(
    input.familyMemberIds.flatMap((familyMemberId) =>
      input.items.map((item) =>
        prisma.packingExtra.create({
          data: {
            familyGroupId: ctx.familyGroupId,
            familyMemberId,
            date,
            text: item.text,
            kind: item.kind,
            eventId: input.eventId ?? null,
            source: options.source ?? "MANUAL",
            createdByUserId: ctx.user.id,
          },
        })
      )
    )
  );
  publishDomainEvent({ type: "PACKING_EXTRA_CREATED", familyGroupId: ctx.familyGroupId });
  return created.map((extra) => toPackingExtraDTO(extra, family.timezone));
}

/** Deletes the given extras; every id must belong to the family (all-or-nothing). */
export async function deletePackingExtras(ctx: FamilyContext, ids: number[]): Promise<void> {
  const unique = Array.from(new Set(ids));
  if (unique.length === 0) return;
  const count = await prisma.packingExtra.count({ where: { id: { in: unique }, familyGroupId: ctx.familyGroupId } });
  if (count !== unique.length) throw new ApiError(404, "not found");
  await prisma.packingExtra.deleteMany({ where: { id: { in: unique }, familyGroupId: ctx.familyGroupId } });
  publishDomainEvent({ type: "PACKING_EXTRA_DELETED", familyGroupId: ctx.familyGroupId });
}

// ---------------------------------------------------------------------------------------
// Message formatter (plumbing for the scheduled evening/morning messages, §6.4)
// ---------------------------------------------------------------------------------------

export type PackingMessageMode = "evening" | "morning";

export type PackingMessageOptions = {
  /** The day's events, listed under the packing lines. */
  daySummary?: Pick<CalendarOccurrence, "title" | "startAt" | "allDay" | "participants">[];
  /** For the daySummary's times; defaults to Europe/London like FamilyGroup.timezone. */
  timezone?: string;
};

/** "Swim kit under uniform" -> "swim kit under uniform" mid-sentence; acronyms ("PE kit") kept. */
function lowerFirst(text: string): string {
  return /^[A-Z][a-z]/.test(text) ? text.charAt(0).toLowerCase() + text.slice(1) : text;
}

/** Lines only backed by an LLM suggestion are flagged, since no parent confirmed them. */
function lineText(line: PackingLine): string {
  return line.sources.every((s) => s.type === "suggestion") ? `${line.text} (suggested)` : line.text;
}

function bullets(lines: PackingLine[]): string {
  return lines.map((line) => `• ${lineText(line)}`).join(" ");
}

function phrase(lines: PackingLine[]): string {
  return lines.map((line) => lowerFirst(lineText(line))).join(", ");
}

/**
 * Pure, channel-neutral text for the evening ("pack tonight": BRING + DO, with tomorrow
 * morning's WEAR as a heads-up) and morning (WEAR, plus a BRING recap) messages
 * (docs/ASSISTANT_WEB.md §6.2/§6.4). `list` is the list for the day being packed for: the
 * evening message is sent the night before it.
 */
export function formatPackingMessage(
  list: PackingList,
  mode: PackingMessageMode,
  opts: PackingMessageOptions = {}
): string {
  const dayName = DateTime.fromISO(list.date).toFormat("cccc");
  const out: string[] = [
    mode === "evening" ? `🎒 Pack tonight for ${dayName}` : `☀️ Good morning! Packing for today, ${dayName}`,
  ];

  let anything = false;
  for (const member of list.members) {
    const body: string[] = [];
    if (mode === "evening") {
      if (member.bring.length) body.push(bullets(member.bring));
      if (member.do.length) body.push(`To do: ${phrase(member.do)}`);
      if (member.wear.length) body.push(`Tomorrow morning: wear ${phrase(member.wear)}`);
    } else {
      if (member.wear.length) body.push(`Wear: ${phrase(member.wear)}`);
      if (member.bring.length) body.push(`In the bag? ${bullets(member.bring)}`);
      if (member.do.length) body.push(`Don't forget: ${phrase(member.do)}`);
    }
    if (body.length === 0) continue;
    anything = true;
    out.push(member.reasons.length ? `${member.name} (${member.reasons.join(", ")})` : member.name, ...body);
  }
  if (!anything) out.push("Nothing extra to pack.");

  if (opts.daySummary?.length) {
    const timezone = opts.timezone ?? "Europe/London";
    out.push(mode === "evening" ? `📅 ${dayName}:` : "📅 Today:");
    for (const event of [...opts.daySummary].sort((a, b) => a.startAt.getTime() - b.startAt.getTime())) {
      const time = event.allDay ? "All day" : DateTime.fromJSDate(event.startAt, { zone: timezone }).toFormat("HH:mm");
      const who = event.participants.map((p) => p.name);
      out.push(`• ${time} ${event.title}${who.length ? ` (${who.join(", ")})` : ""}`);
    }
  }
  return out.join("\n");
}
