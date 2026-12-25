import { DateTime } from "luxon";
import { Prisma, type AssistantSource, type GiftOccasion, type GiftStatus } from "@prisma/client";
import type { z } from "zod";
import { prisma } from "@/lib/prisma";
import type { FamilyContext } from "@/lib/authz";
import { ApiError } from "@/lib/api-errors";
import { getFamilyTimezone } from "@/lib/calendar";
import { publishDomainEvent } from "@/lib/realtime";
import { computeOccasionFields } from "@/lib/specialOccasions";
import {
  canEditIdea,
  canSeeIdea,
  canSetStatus,
  findBirthday,
  nextChristmas,
  normaliseName,
  visibleStatus,
} from "@/lib/giftRules";
import type {
  giftIdeaCreateSchema,
  giftIdeaUpdateSchema,
  giftPersonUpdateSchema,
} from "@/lib/schemas";

/**
 * Gift ideas (docs/GIFTS.md). Every read and write goes through canSeeIdea for the login
 * asking; something the caller can't see behaves exactly as if it didn't exist (404, never
 * 403, and no counts), so nobody learns that a surprise is being planned.
 */

export type GiftIdeaDTO = {
  id: number;
  personId: number;
  text: string;
  notes: string | null;
  link: string | null;
  price: string | null;
  occasion: GiftOccasion;
  status: GiftStatus;
  /** YYYY-MM-DD, GIVEN only. */
  givenOn: string | null;
  isPrivate: boolean;
  addedBy: string;
  isMine: boolean;
  canEdit: boolean;
  canSetStatus: boolean;
};

export type GiftPersonDTO = {
  id: number;
  name: string;
  familyMemberId: number | null;
  /** The signed-in user's own list. */
  isViewer: boolean;
  /** Has a login, so ideas others add are hidden from them. */
  hasLogin: boolean;
  birthday: { occasionId: number; title: string; date: string; daysUntil: number; turning: number } | null;
  birthdayOccasionId: number | null;
  ideas: GiftIdeaDTO[];
};

export type GiftListsDTO = {
  people: GiftPersonDTO[];
  christmas: { date: string; daysUntil: number };
  /** Birthdays on the Special Occasions page, for linking by hand. */
  birthdays: { id: number; title: string }[];
};

/** Who is asking. Unlinked assistant senders only have a stand-in user, so they're refused. */
function viewerId(ctx: FamilyContext): string {
  if (ctx.identityUnknown) throw new ApiError(403, "gift lists need your login linked");
  return ctx.user.id;
}

const personInclude = { familyMember: { select: { name: true, linkedUserId: true, active: true } } } as const;
type PersonRow = Prisma.GiftPersonGetPayload<{ include: typeof personInclude }>;
const ideaInclude = { person: { include: personInclude } } as const;
type IdeaRow = Prisma.GiftIdeaGetPayload<{ include: typeof ideaInclude }>;

function personName(person: PersonRow): string {
  return person.familyMember?.name ?? person.name ?? "Someone";
}

function access(idea: { addedByUserId: string; isPrivate: boolean }, person: PersonRow) {
  return {
    addedByUserId: idea.addedByUserId,
    isPrivate: idea.isPrivate,
    recipientUserId: person.familyMember?.linkedUserId ?? null,
  };
}

async function familyToday(familyGroupId: number): Promise<DateTime> {
  return DateTime.now().setZone(await getFamilyTimezone(familyGroupId)).startOf("day");
}

const utcDay = (isoDate: string) => new Date(`${isoDate}T00:00:00.000Z`);

/** Every active roster member has a list; rows are created on first read, like ShoppingList. */
async function ensureMemberLists(familyGroupId: number): Promise<void> {
  const missing = await prisma.familyMember.findMany({
    where: { familyGroupId, active: true, giftPerson: null },
    select: { id: true },
  });
  if (missing.length === 0) return;
  await prisma.giftPerson.createMany({
    data: missing.map((m) => ({ familyGroupId, familyMemberId: m.id })),
    skipDuplicates: true,
  });
}

export async function listGifts(ctx: FamilyContext): Promise<GiftListsDTO> {
  const viewer = viewerId(ctx);
  const { familyGroupId } = ctx;
  await ensureMemberLists(familyGroupId);
  const [people, occasions, members, users, today] = await Promise.all([
    prisma.giftPerson.findMany({
      where: { familyGroupId },
      include: { ...personInclude, ideas: { orderBy: { id: "asc" } } },
      orderBy: { id: "asc" },
    }),
    prisma.specialOccasion.findMany({ where: { familyGroupId, type: "BIRTHDAY", isSomber: false }, orderBy: { title: "asc" } }),
    prisma.familyMember.findMany({ where: { familyGroupId, linkedUserId: { not: null } }, select: { name: true, linkedUserId: true } }),
    prisma.familyMembership.findMany({ where: { familyGroupId }, select: { user: { select: { id: true, name: true } } } }),
    familyToday(familyGroupId),
  ]);
  const authors = new Map(users.map((u) => [u.user.id, u.user.name]));
  for (const m of members) authors.set(m.linkedUserId!, m.name);

  const out: GiftPersonDTO[] = [];
  for (const person of people) {
    if (person.familyMember && !person.familyMember.active) continue;
    const ideas = person.ideas.filter((i) => canSeeIdea(viewer, access(i, person)));
    if (!person.familyMember && !person.listed && ideas.length === 0) continue;

    const name = personName(person);
    const birthday = findBirthday({ name, birthdayOccasionId: person.birthdayOccasionId }, occasions);
    const when = birthday && computeOccasionFields(birthday.originalDate, today);
    out.push({
      id: person.id,
      name,
      familyMemberId: person.familyMemberId,
      isViewer: person.familyMember?.linkedUserId === viewer,
      hasLogin: !!person.familyMember?.linkedUserId,
      birthday:
        birthday && when
          ? {
              occasionId: birthday.id,
              title: birthday.title,
              date: when.nextOccurrenceDate.toISODate()!,
              daysUntil: when.daysUntil,
              turning: when.computedYears,
            }
          : null,
      birthdayOccasionId: person.birthdayOccasionId,
      ideas: ideas.map((idea) => {
        const a = access(idea, person);
        const status = visibleStatus(viewer, { ...a, status: idea.status });
        return {
          id: idea.id,
          personId: person.id,
          text: idea.text,
          notes: idea.notes,
          link: idea.link,
          price: idea.price,
          occasion: idea.occasion,
          status,
          givenOn: status === "GIVEN" && idea.givenOn ? idea.givenOn.toISOString().slice(0, 10) : null,
          isPrivate: idea.isPrivate,
          addedBy: authors.get(idea.addedByUserId) ?? "Someone",
          isMine: idea.addedByUserId === viewer,
          canEdit: canEditIdea(viewer, a),
          canSetStatus: canSetStatus(viewer, a),
        };
      }),
    });
  }
  // Family first (roster order), then everyone else by name.
  out.sort((a, b) => {
    if (a.familyMemberId !== null && b.familyMemberId !== null) return a.familyMemberId - b.familyMemberId;
    if (a.familyMemberId !== null || b.familyMemberId !== null) return a.familyMemberId !== null ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return { people: out, christmas: nextChristmas(today), birthdays: occasions.map((o) => ({ id: o.id, title: o.title })) };
}

// ---------------------------------------------------------------------------------------
// People
// ---------------------------------------------------------------------------------------

/** A target for new ideas: an existing list, a roster member, or anyone else by name. */
export type GiftTarget = { personId: number } | { memberId: number } | { name: string };

/**
 * Finds the person, creating them if they're new. `listed` says whether this use should make
 * them visible to the whole family (anything but a private idea); it never un-lists anyone.
 */
async function findOrCreatePerson(
  ctx: FamilyContext,
  target: GiftTarget,
  listed: boolean
): Promise<{ person: PersonRow; created: boolean }> {
  const { familyGroupId } = ctx;
  if ("personId" in target) {
    const person = await prisma.giftPerson.findFirst({ where: { id: target.personId, familyGroupId }, include: personInclude });
    if (!person) throw new ApiError(404, "not found");
    return { person: await list(person), created: false };
  }
  if ("memberId" in target) {
    const member = await prisma.familyMember.findFirst({ where: { id: target.memberId, familyGroupId } });
    if (!member) throw new ApiError(404, "not found");
    const person = await prisma.giftPerson.upsert({
      where: { familyMemberId: member.id },
      create: { familyGroupId, familyMemberId: member.id },
      update: {},
      include: personInclude,
    });
    return { person, created: false };
  }
  const byName = () =>
    prisma.giftPerson.findMany({ where: { familyGroupId, name: { not: null } }, include: personInclude }).then((all) =>
      all.find((p) => normaliseName(p.name!) === normaliseName(target.name))
    );
  const existing = await byName();
  if (existing) return { person: await list(existing), created: false };
  try {
    const person = await prisma.giftPerson.create({
      data: { familyGroupId, name: target.name, listed },
      include: personInclude,
    });
    return { person, created: true };
  } catch (error) {
    // Both parents adding the same new person at once.
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      const raced = await byName();
      if (raced) return { person: await list(raced), created: false };
    }
    throw error;
  }

  async function list(person: PersonRow): Promise<PersonRow> {
    if (!listed || person.listed) return person;
    return prisma.giftPerson.update({ where: { id: person.id }, data: { listed: true }, include: personInclude });
  }
}

async function assertNotFamilyName(familyGroupId: number, name: string): Promise<void> {
  const members = await prisma.familyMember.findMany({ where: { familyGroupId, active: true }, select: { name: true } });
  if (members.some((m) => normaliseName(m.name) === normaliseName(name))) {
    throw new ApiError(409, `${name} is already in the family, so they have a list`);
  }
}

export async function createGiftPerson(ctx: FamilyContext, name: string): Promise<{ id: number }> {
  viewerId(ctx);
  await assertNotFamilyName(ctx.familyGroupId, name);
  const { person } = await findOrCreatePerson(ctx, { name }, true);
  publishDomainEvent({ type: "GIFTS_UPDATED", familyGroupId: ctx.familyGroupId });
  return { id: person.id };
}

/** A person the caller can see on the page, or 404. */
async function findVisiblePerson(ctx: FamilyContext, id: number) {
  const viewer = viewerId(ctx);
  const person = await prisma.giftPerson.findFirst({
    where: { id, familyGroupId: ctx.familyGroupId },
    include: { ...personInclude, ideas: true },
  });
  if (!person) throw new ApiError(404, "not found");
  const visible = person.ideas.filter((i) => canSeeIdea(viewer, access(i, person)));
  if (!person.familyMember && !person.listed && visible.length === 0) throw new ApiError(404, "not found");
  return { person, visible };
}

export async function updateGiftPerson(
  ctx: FamilyContext,
  id: number,
  input: z.infer<typeof giftPersonUpdateSchema>
): Promise<void> {
  const { person } = await findVisiblePerson(ctx, id);
  if (input.name !== undefined) {
    if (person.familyMemberId !== null) throw new ApiError(400, "rename family members on the Family page");
    await assertNotFamilyName(ctx.familyGroupId, input.name);
    const others = await prisma.giftPerson.findMany({
      where: { familyGroupId: ctx.familyGroupId, name: { not: null }, id: { not: id } },
      select: { name: true },
    });
    if (others.some((o) => normaliseName(o.name!) === normaliseName(input.name!))) {
      throw new ApiError(409, "that name is already in use");
    }
  }
  if (input.birthdayOccasionId != null) {
    const count = await prisma.specialOccasion.count({
      where: { id: input.birthdayOccasionId, familyGroupId: ctx.familyGroupId, type: "BIRTHDAY" },
    });
    if (count === 0) throw new ApiError(400, "invalid birthday");
  }
  await prisma.giftPerson.update({
    where: { id },
    data: { name: input.name, birthdayOccasionId: input.birthdayOccasionId },
  });
  publishDomainEvent({ type: "GIFTS_UPDATED", familyGroupId: ctx.familyGroupId });
}

/**
 * Removes someone outside the family and their ideas. If somebody else has private ideas for
 * them, those survive and the person is just un-listed -- so nothing is lost, and the caller
 * isn't told.
 */
export async function deleteGiftPerson(ctx: FamilyContext, id: number): Promise<void> {
  const { person, visible } = await findVisiblePerson(ctx, id);
  if (person.familyMemberId !== null) throw new ApiError(400, "family members always have a list");
  await prisma.$transaction(async (tx) => {
    await tx.giftIdea.deleteMany({ where: { id: { in: visible.map((i) => i.id) } } });
    const { count } = await tx.giftPerson.deleteMany({ where: { id, ideas: { none: {} } } });
    if (count === 0) await tx.giftPerson.update({ where: { id }, data: { listed: false } });
  });
  publishDomainEvent({ type: "GIFTS_UPDATED", familyGroupId: ctx.familyGroupId });
}

// ---------------------------------------------------------------------------------------
// Ideas
// ---------------------------------------------------------------------------------------

type NewIdea = Omit<z.infer<typeof giftIdeaCreateSchema>, "personId">;

export async function addGiftIdeas(
  ctx: FamilyContext,
  target: GiftTarget,
  ideas: NewIdea[],
  options: { source?: AssistantSource } = {}
): Promise<{ ideaIds: number[]; personId: number; personCreated: boolean }> {
  const viewer = viewerId(ctx);
  if ("personId" in target) await findVisiblePerson(ctx, target.personId);
  const { person, created } = await findOrCreatePerson(ctx, target, ideas.some((i) => !i.isPrivate));
  const rows = await prisma.$transaction(
    ideas.map((idea) =>
      prisma.giftIdea.create({
        data: {
          personId: person.id,
          text: idea.text,
          notes: idea.notes ?? null,
          link: idea.link ?? null,
          price: idea.price ?? null,
          occasion: idea.occasion ?? "ANY",
          isPrivate: idea.isPrivate ?? false,
          addedByUserId: viewer,
          source: options.source ?? "MANUAL",
        },
        select: { id: true },
      })
    )
  );
  publishDomainEvent({ type: "GIFTS_UPDATED", familyGroupId: ctx.familyGroupId });
  return { ideaIds: rows.map((r) => r.id), personId: person.id, personCreated: created };
}

/** An idea the caller can see, or 404. */
export async function findVisibleIdea(ctx: FamilyContext, id: number): Promise<IdeaRow & { personName: string }> {
  const viewer = viewerId(ctx);
  const idea = await prisma.giftIdea.findFirst({
    where: { id, person: { familyGroupId: ctx.familyGroupId } },
    include: ideaInclude,
  });
  if (!idea || !canSeeIdea(viewer, access(idea, idea.person))) throw new ApiError(404, "not found");
  return { ...idea, personName: personName(idea.person) };
}

/** `givenOn` is only for undo, to put back the original date. */
export type GiftIdeaPatch = z.infer<typeof giftIdeaUpdateSchema> & { givenOn?: string | null };

/** Throws unless the caller may make this change. */
function assertCanPatch(ctx: FamilyContext, idea: IdeaRow, patch: GiftIdeaPatch): void {
  const viewer = viewerId(ctx);
  const a = access(idea, idea.person);
  const { status, text, notes, link, price, occasion, isPrivate } = patch;
  if (status !== undefined && !canSetStatus(viewer, a)) {
    throw new ApiError(403, "you can't mark gifts for yourself as bought or given");
  }
  if ([text, notes, link, price, occasion, isPrivate].some((v) => v !== undefined) && !canEditIdea(viewer, a)) {
    throw new ApiError(403, "only the person who added that idea can change it");
  }
  // Otherwise making someone else's idea private would hide it from the person who did it.
  if (isPrivate !== undefined && idea.addedByUserId !== viewer) {
    throw new ApiError(403, "only the person who added that idea can make it private");
  }
}

export async function updateGiftIdea(ctx: FamilyContext, id: number, patch: GiftIdeaPatch): Promise<void> {
  const idea = await findVisibleIdea(ctx, id);
  assertCanPatch(ctx, idea, patch);
  let givenOn: Date | null | undefined;
  if (patch.givenOn !== undefined) givenOn = patch.givenOn ? utcDay(patch.givenOn) : null;
  else if (patch.status === "GIVEN") {
    if (idea.status !== "GIVEN") givenOn = utcDay((await familyToday(ctx.familyGroupId)).toISODate()!);
  } else if (patch.status !== undefined) givenOn = null;

  await prisma.giftIdea.update({
    where: { id },
    data: {
      text: patch.text,
      notes: patch.notes,
      link: patch.link,
      price: patch.price,
      occasion: patch.occasion,
      status: patch.status,
      isPrivate: patch.isPrivate,
      givenOn,
      // Sharing an idea also shows the family who it's for.
      ...(patch.isPrivate === false && !idea.person.listed ? { person: { update: { listed: true } } } : {}),
    },
  });
  publishDomainEvent({ type: "GIFTS_UPDATED", familyGroupId: ctx.familyGroupId });
}

function assertCanDelete(ctx: FamilyContext, idea: IdeaRow): void {
  if (!canEditIdea(viewerId(ctx), access(idea, idea.person))) {
    throw new ApiError(403, "only the person who added that idea can remove it");
  }
}

export async function deleteGiftIdea(ctx: FamilyContext, id: number): Promise<void> {
  const idea = await findVisibleIdea(ctx, id);
  assertCanDelete(ctx, idea);
  await prisma.giftIdea.delete({ where: { id } });
  // A person who only existed for private ideas goes with the last of them.
  await prisma.giftPerson.deleteMany({
    where: { id: idea.personId, familyMemberId: null, listed: false, ideas: { none: {} } },
  });
  publishDomainEvent({ type: "GIFTS_UPDATED", familyGroupId: ctx.familyGroupId });
}

// ---------------------------------------------------------------------------------------
// Assistant undo (lib/assistant/ops.ts)
// ---------------------------------------------------------------------------------------

export type GiftIdeaSnapshot = {
  target: { memberId: number } | { name: string };
  text: string;
  notes: string | null;
  link: string | null;
  price: string | null;
  occasion: GiftOccasion;
  status: GiftStatus;
  givenOn: string | null;
  isPrivate: boolean;
  addedByUserId: string;
  source: AssistantSource;
};

export function snapshotIdea(idea: IdeaRow): GiftIdeaSnapshot {
  const { person } = idea;
  return {
    target: person.familyMemberId !== null ? { memberId: person.familyMemberId } : { name: person.name ?? "Someone" },
    text: idea.text,
    notes: idea.notes,
    link: idea.link,
    price: idea.price,
    occasion: idea.occasion,
    status: idea.status,
    givenOn: idea.givenOn?.toISOString().slice(0, 10) ?? null,
    isPrivate: idea.isPrivate,
    addedByUserId: idea.addedByUserId,
    source: idea.source,
  };
}

/** Puts a removed idea back, still credited to (and visible as) whoever first added it. */
export async function restoreGiftIdea(ctx: FamilyContext, snapshot: GiftIdeaSnapshot): Promise<number> {
  viewerId(ctx);
  const { target, givenOn, ...data } = snapshot;
  const { person } = await findOrCreatePerson(ctx, target, !data.isPrivate);
  const idea = await prisma.giftIdea.create({
    data: { ...data, givenOn: givenOn ? utcDay(givenOn) : null, personId: person.id },
  });
  publishDomainEvent({ type: "GIFTS_UPDATED", familyGroupId: ctx.familyGroupId });
  return idea.id;
}

/** Undo of an add: the caller's own ideas, plus the person if that add created them and
 * nothing else has been added since. Already-removed ideas are fine. */
export async function undoAddGiftIdeas(ctx: FamilyContext, ideaIds: number[], createdPersonId: number | null): Promise<void> {
  await prisma.giftIdea.deleteMany({
    where: { id: { in: ideaIds }, addedByUserId: viewerId(ctx), person: { familyGroupId: ctx.familyGroupId } },
  });
  if (createdPersonId !== null) {
    await prisma.giftPerson.deleteMany({
      where: { id: createdPersonId, familyGroupId: ctx.familyGroupId, familyMemberId: null, ideas: { none: {} } },
    });
  }
  publishDomainEvent({ type: "GIFTS_UPDATED", familyGroupId: ctx.familyGroupId });
}
