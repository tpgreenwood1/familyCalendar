import { DateTime } from "luxon";
import { Prisma, type AllowedSender } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { listFamilyEventsInRange, type CalendarOccurrence } from "@/lib/calendar";
import { applicableRules, getKitLine } from "@/lib/assistant/kit";
import { loadPackingRules, type PackingRuleWithRelations } from "@/lib/packing";
import { sendReminder } from "@/lib/messaging";
import { logError, logEvent, maskWaId } from "@/lib/log";

/**
 * Reminder engine behind POST /api/cron/tick (docs/ASSISTANT.md §1). The tick runs every
 * 5 minutes from a Cloudflare Worker, so each slot is a *window*, not an exact minute: a
 * missed or late tick still sends, and ReminderLog makes sure a reminder goes out at most
 * once per channel however many ticks land in the window.
 *
 * All slot times are in the family's timezone (FamilyGroup.timezone, Europe/London by
 * default); everything is stored in UTC and converted here, so BST/GMT changes just work.
 */

export const DIGEST_WINDOW = { start: 7 * 60, end: 10 * 60 }; // 07:00-10:00 local
export const EVENING_WINDOW = { start: 19 * 60 + 30, end: 22 * 60 }; // 19:30-22:00 local

export const LAST_TICK_KEY = "assistant.last_tick_at";

/**
 * Master switch for the whole reminder side (scheduled WhatsApp digests/lead reminders and
 * wall-tablet announcements). Off unless REMINDERS_ENABLED is exactly "true", so the
 * inbound WhatsApp assistant can run on its own without templates or the scheduler Worker
 * (docs/ASSISTANT.md "Inbound only (minimal setup)").
 */
export function remindersEnabled(): boolean {
  return process.env.REMINDERS_ENABLED === "true";
}

export type ReminderKind = "digest_am" | "eve_before" | `lead_${number}`;

export function defaultLeadMinutes(): number {
  const parsed = Number(process.env.REMINDER_LEAD_MINUTES ?? 60);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 60;
}

function minutesOfDay(local: DateTime): number {
  return local.hour * 60 + local.minute;
}

export function isDigestDue(local: DateTime): boolean {
  const m = minutesOfDay(local);
  return m >= DIGEST_WINDOW.start && m < DIGEST_WINDOW.end;
}

export function isEveningDue(local: DateTime): boolean {
  const m = minutesOfDay(local);
  return m >= EVENING_WINDOW.start && m < EVENING_WINDOW.end;
}

/** Lead reminder is due from (start - lead) until the event starts. */
export function isLeadDue(startAt: Date, now: Date, leadMinutes: number): boolean {
  if (leadMinutes <= 0) return false;
  const start = startAt.getTime();
  return now.getTime() >= start - leadMinutes * 60_000 && now.getTime() < start;
}

export function formatClock(date: Date, timezone: string): string {
  return DateTime.fromJSDate(date, { zone: timezone }).toFormat("HH:mm");
}

/** "4:30pm" -- reads naturally when spoken by the tablet. */
export function formatSpokenTime(date: Date, timezone: string): string {
  const dt = DateTime.fromJSDate(date, { zone: timezone });
  return dt.minute === 0 ? dt.toFormat("h a").toLowerCase().replace(" ", "") : dt.toFormat("h:mm a").toLowerCase().replace(" ", "");
}

function who(occurrence: CalendarOccurrence): string {
  const names = occurrence.participants.map((p) => p.name);
  return names.length ? ` (${names.join(", ")})` : "";
}

type DayItem = { occurrence: CalendarOccurrence; kit: string | null };

/** WhatsApp body for a list of the day's events, kit line under each that has one. */
export function formatDayMessage(heading: string, items: DayItem[], timezone: string, kitLabel: string): string {
  const lines = [heading];
  for (const { occurrence, kit } of items) {
    const time = occurrence.allDay ? "All day" : formatClock(occurrence.startAt, timezone);
    lines.push(`• ${time} ${occurrence.title}${who(occurrence)}`);
    if (kit) lines.push(`   ${kitLabel}: ${kit}`);
  }
  return lines.join("\n");
}

/** Tablet announcement: short sentences for speechSynthesis. */
export function formatDaySpeech(intro: string, items: DayItem[], timezone: string, kitVerb: string): string {
  const parts = items.map(({ occurrence, kit }) => {
    const time = occurrence.allDay ? "" : ` at ${formatSpokenTime(occurrence.startAt, timezone)}`;
    const people = occurrence.participants.map((p) => p.name).join(" and ");
    const base = `${occurrence.title}${people ? ` for ${people}` : ""}${time}.`;
    return kit ? `${base} ${kitVerb} ${kit}.` : base;
  });
  return `${intro} ${parts.join(" ")}`;
}

/** Stable key for one occurrence of an event (recurring events share an id). */
export function occurrenceKey(occurrence: { eventId: number; startAt: Date }): string {
  return `${occurrence.eventId}@${occurrence.startAt.toISOString()}`;
}

/** Claims a reminder slot. Inserting *before* sending (rather than check-then-insert)
 * means two overlapping ticks can't both send: the second hits the primary key. */
async function claim(eventId: string, kind: string, channel: string): Promise<boolean> {
  try {
    await prisma.reminderLog.create({ data: { eventId, kind, channel } });
    return true;
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") return false;
    throw error;
  }
}

async function release(eventId: string, kind: string, channel: string): Promise<void> {
  await prisma.reminderLog.deleteMany({ where: { eventId, kind, channel } });
}

type Delivery = {
  familyGroupId: number;
  key: string;
  kind: ReminderKind;
  whatsappText: string;
  template: { name: string; params: string[] };
  tabletText: string;
  senders: AllowedSender[];
};

export type TickStats = { sent: number; skipped: number; failed: number };

async function deliver(d: Delivery, stats: TickStats): Promise<void> {
  if (await claim(d.key, d.kind, "tablet")) {
    await prisma.announcement.create({
      data: { familyGroupId: d.familyGroupId, text: d.tabletText, speakAt: new Date() },
    });
    stats.sent++;
  } else {
    stats.skipped++;
  }

  for (const sender of d.senders) {
    const channel = `wa:${sender.waId}`;
    if (!(await claim(d.key, d.kind, channel))) {
      stats.skipped++;
      continue;
    }
    try {
      await sendReminder(sender.waId, d.whatsappText, d.template);
      stats.sent++;
    } catch (error) {
      // Free the slot so the next tick (5 minutes later, still inside the window) retries.
      await release(d.key, d.kind, channel);
      stats.failed++;
      logError("reminder.send_failed", error, { kind: d.kind, to: maskWaId(sender.waId) });
    }
  }
}

async function withKit(occurrences: CalendarOccurrence[], rules: PackingRuleWithRelations[]): Promise<DayItem[]> {
  const items: DayItem[] = [];
  for (const occurrence of occurrences) items.push({ occurrence, kit: await getKitLine(occurrence, rules) });
  return items;
}

const TEMPLATE_DIGEST = () => process.env.WA_TEMPLATE_DIGEST || "daily_digest";
const TEMPLATE_REMINDER = () => process.env.WA_TEMPLATE_REMINDER || "event_reminder";

export type TickOptions = { now?: Date; only?: "digest" };

/** One scheduler tick for every family. Safe to call any number of times. */
export async function runTick(options: TickOptions = {}): Promise<TickStats> {
  const now = options.now ?? new Date();
  const stats: TickStats = { sent: 0, skipped: 0, failed: 0 };
  const families = await prisma.familyGroup.findMany({ select: { id: true, timezone: true } });

  for (const family of families) {
    try {
      // Packing rules are family-scoped (docs/ASSISTANT_WEB.md D9), unlike the old kit_rules.
      const rules = await loadPackingRules(family.id);
      await tickFamily(family, rules, now, options, stats);
    } catch (error) {
      stats.failed++;
      logError("reminder.family_failed", error, { familyGroupId: family.id });
    }
  }

  // Heartbeat for GET /api/health, so a stopped scheduler Worker is noticed.
  await prisma.appConfig
    .upsert({
      where: { key: LAST_TICK_KEY },
      create: { key: LAST_TICK_KEY, value: now.toISOString() },
      update: { value: now.toISOString() },
    })
    .catch((error) => logError("reminder.heartbeat_failed", error));

  logEvent("reminder.tick", { ...stats, families: families.length, only: options.only ?? "all" });
  return stats;
}

async function tickFamily(
  family: { id: number; timezone: string },
  rules: PackingRuleWithRelations[],
  now: Date,
  options: TickOptions,
  stats: TickStats
): Promise<void> {
  const tz = family.timezone;
  const local = DateTime.fromJSDate(now, { zone: tz });
  const senders = await prisma.allowedSender.findMany({ where: { familyGroupId: family.id } });

  if (isDigestDue(local)) {
    const dayStart = local.startOf("day");
    const events = await listFamilyEventsInRange(family.id, dayStart.toJSDate(), dayStart.endOf("day").toJSDate());
    if (events.length) {
      const items = await withKit(events, rules);
      const label = dayStart.toFormat("ccc d LLL");
      const text = formatDayMessage(`Good morning! Today, ${label}:`, items, tz, "Bring");
      await deliver(
        {
          familyGroupId: family.id,
          key: `digest:${family.id}:${dayStart.toISODate()}`,
          kind: "digest_am",
          whatsappText: text,
          template: { name: TEMPLATE_DIGEST(), params: [text] },
          tabletText: formatDaySpeech("Good morning. Today:", items, tz, "Bring"),
          senders,
        },
        stats
      );
    }
  }

  if (options.only === "digest") return;

  if (isEveningDue(local)) {
    const tomorrow = local.plus({ days: 1 }).startOf("day");
    const events = await listFamilyEventsInRange(family.id, tomorrow.toJSDate(), tomorrow.endOf("day").toJSDate());
    // Only events that actually start tomorrow (not a multi-day event already running).
    const starting = events.filter((e) => e.startAt >= tomorrow.toJSDate());
    if (starting.length) {
      const items = await withKit(starting, rules);
      const label = tomorrow.toFormat("ccc d LLL");
      const text = formatDayMessage(`Tomorrow, ${label}:`, items, tz, "🎒 Pack tonight");
      await deliver(
        {
          familyGroupId: family.id,
          key: `eve:${family.id}:${tomorrow.toISODate()}`,
          kind: "eve_before",
          whatsappText: text,
          template: { name: TEMPLATE_DIGEST(), params: [text] },
          tabletText: formatDaySpeech("Tomorrow:", items, tz, "Pack"),
          senders,
        },
        stats
      );
    }
  }

  // Lead reminders: per-event, default lead overridable per "event type" via a packing
  // rule's reminderLeadMinutes (the first applicable rule, by id, decides).
  const defaultLead = defaultLeadMinutes();
  const maxLead = Math.max(defaultLead, ...rules.map((r) => r.reminderLeadMinutes ?? 0));
  if (maxLead <= 0) return;
  const upcoming = await listFamilyEventsInRange(family.id, now, new Date(now.getTime() + maxLead * 60_000));
  for (const occurrence of upcoming) {
    if (occurrence.allDay) continue;
    const lead = applicableRules(occurrence, rules)[0]?.reminderLeadMinutes ?? defaultLead;
    if (!isLeadDue(occurrence.startAt, now, lead)) continue;
    const kit = await getKitLine(occurrence, rules);
    const time = formatClock(occurrence.startAt, tz);
    const text = `⏰ ${occurrence.title}${who(occurrence)} at ${time}${kit ? `\n🎒 Bring: ${kit}` : ""}`;
    const spoken = `${occurrence.title} starts at ${formatSpokenTime(occurrence.startAt, tz)}.${kit ? ` Bring ${kit}.` : ""}`;
    await deliver(
      {
        familyGroupId: family.id,
        key: occurrenceKey(occurrence),
        kind: `lead_${lead}`,
        whatsappText: text,
        template: { name: TEMPLATE_REMINDER(), params: [occurrence.title, time, kit ?? "nothing extra"] },
        tabletText: spoken,
        senders,
      },
      stats
    );
  }
}
