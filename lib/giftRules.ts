import { DateTime } from "luxon";
import type { GiftOccasion, GiftStatus } from "@prisma/client";

/**
 * Pure gift-list rules (docs/GIFTS.md): who can see and change an idea, name and birthday
 * matching, and what's coming up. No Prisma or server imports, so the page uses it too.
 */

export type IdeaAccess = {
  addedByUserId: string;
  isPrivate: boolean;
  /** The login of the person the gift is for, if they have one. */
  recipientUserId: string | null;
};

/** The one visibility rule. Authors always see their own ideas (so your own list doubles as a
 * wish list); a private idea is seen by nobody else; and nobody sees what others have added
 * for them -- without being told anything is hidden. */
export function canSeeIdea(viewerUserId: string, idea: IdeaAccess): boolean {
  if (idea.addedByUserId === viewerUserId) return true;
  if (idea.isPrivate) return false;
  return idea.recipientUserId !== viewerUserId;
}

/** Wording, occasion, privacy and deletion. On a list whose owner can log in, only the author
 * may change these: anything else would show the owner that someone has been at their wish. */
export function canEditIdea(viewerUserId: string, idea: IdeaAccess): boolean {
  if (!canSeeIdea(viewerUserId, idea)) return false;
  return idea.addedByUserId === viewerUserId || idea.recipientUserId === null;
}

/** Bought/given is for everyone but the person it's for. */
export function canSetStatus(viewerUserId: string, idea: IdeaAccess): boolean {
  return canSeeIdea(viewerUserId, idea) && idea.recipientUserId !== viewerUserId;
}

/** Someone's own wish being bought is still a surprise, so they see it as just an idea. */
export function visibleStatus(viewerUserId: string, idea: IdeaAccess & { status: GiftStatus }): GiftStatus {
  return idea.recipientUserId === viewerUserId && idea.status === "BOUGHT" ? "IDEA" : idea.status;
}

export function normaliseName(name: string): string {
  return name.trim().toLowerCase().replace(/[’‘`]/g, "'").replace(/\s+/g, " ");
}

/** "Grandad's Birthday" / "grandads birthday" for Grandad. Exact on purpose: "Grandad's 80th"
 * has to be linked by hand rather than guessed. */
export function isBirthdayTitleFor(title: string, name: string): boolean {
  const t = normaliseName(title);
  const n = normaliseName(name);
  return ["'s", "'", "s", ""].some((suffix) => t === `${n}${suffix} birthday`);
}

export type BirthdayOccasion = { id: number; title: string; type: string; isSomber: boolean };

/** The person's birthday entry: the one linked by hand, else the one named after them. */
export function findBirthday<T extends BirthdayOccasion>(
  person: { name: string; birthdayOccasionId: number | null },
  occasions: T[]
): T | null {
  const birthdays = occasions.filter((o) => o.type === "BIRTHDAY" && !o.isSomber);
  return (
    birthdays.find((o) => o.id === person.birthdayOccasionId) ??
    birthdays.find((o) => isBirthdayTitleFor(o.title, person.name)) ??
    null
  );
}

/** This year's 25 December, or next year's from Boxing Day. */
export function nextChristmas(today: DateTime): { date: string; daysUntil: number } {
  const start = today.startOf("day");
  let date = start.set({ month: 12, day: 25 });
  if (date < start) date = date.plus({ years: 1 });
  return { date: date.toISODate()!, daysUntil: Math.round(date.diff(start, "days").days) };
}

export const GIFT_OCCASION_LABEL: Record<GiftOccasion, string> = {
  ANY: "Any time",
  CHRISTMAS: "Christmas",
  BIRTHDAY: "Birthday",
};

/** "Christmas 2026" / "Birthday 2026" / "2026". Christmas presents ticked off in the new year
 * belong to the Christmas just gone. */
export function givenLabel(occasion: GiftOccasion, givenOn: string | Date | null): string {
  if (!givenOn) return occasion === "ANY" ? "" : GIFT_OCCASION_LABEL[occasion];
  const day = new Date(givenOn);
  const year = day.getUTCFullYear();
  if (occasion === "CHRISTMAS") return `Christmas ${day.getUTCMonth() < 6 ? year - 1 : year}`;
  return occasion === "BIRTHDAY" ? `Birthday ${year}` : `${year}`;
}

/** Given for the occasion on `date`, rather than a previous year's. */
function isRecent(givenOn: string | null, date: string): boolean {
  if (!givenOn) return false;
  // Both YYYY-MM-DD. Plain Date maths keeps Luxon out of the page's bundle.
  return Date.parse(date) - Date.parse(givenOn) <= 90 * 24 * 60 * 60 * 1000;
}

type UpcomingPerson = {
  id: number;
  name: string;
  isViewer: boolean;
  birthday: { daysUntil: number; date: string } | null;
  ideas: { occasion: GiftOccasion; status: GiftStatus; givenOn: string | null }[];
};
export type UpcomingGift<P> = {
  person: P;
  occasion: "CHRISTMAS" | "BIRTHDAY";
  daysUntil: number;
  date: string;
  ideas: number;
  /** Including ones already given for this occasion, e.g. on Christmas morning. */
  bought: number;
};

/**
 * What to shop for, soonest first: birthdays, and Christmas for everyone who has a list.
 * Any-time ideas count towards both. The viewer is left out: their numbers would be
 * misleading, since they can't see what others have planned.
 */
export function upcomingGifts<P extends UpcomingPerson>(
  people: P[],
  christmas: { date: string; daysUntil: number },
  withinDays: { birthday: number; christmas: number } = { birthday: 60, christmas: 90 }
): UpcomingGift<P>[] {
  const out: UpcomingGift<P>[] = [];
  for (const person of people) {
    if (person.isViewer) continue;
    const add = (occasion: "CHRISTMAS" | "BIRTHDAY", when: { date: string; daysUntil: number }) => {
      const open = person.ideas.filter((i) => i.status !== "GIVEN" && (i.occasion === occasion || i.occasion === "ANY"));
      out.push({
        person,
        occasion,
        ...when,
        ideas: open.filter((i) => i.status === "IDEA").length,
        bought:
          open.filter((i) => i.status === "BOUGHT").length +
          person.ideas.filter((i) => i.status === "GIVEN" && i.occasion === occasion && isRecent(i.givenOn, when.date)).length,
      });
    };
    if (person.birthday && person.birthday.daysUntil <= withinDays.birthday) {
      add("BIRTHDAY", { date: person.birthday.date, daysUntil: person.birthday.daysUntil });
    }
    if (christmas.daysUntil <= withinDays.christmas) add("CHRISTMAS", christmas);
  }
  return out.sort((a, b) => a.daysUntil - b.daysUntil || a.person.name.localeCompare(b.person.name));
}
