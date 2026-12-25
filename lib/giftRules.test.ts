import { describe, expect, it } from "vitest";
import { DateTime } from "luxon";
import {
  canEditIdea,
  canSeeIdea,
  canSetStatus,
  findBirthday,
  givenLabel,
  isBirthdayTitleFor,
  nextChristmas,
  upcomingGifts,
  visibleStatus,
} from "@/lib/giftRules";

const ALEX = "u-alex";
const JO = "u-jo";
const idea = (over: Partial<Parameters<typeof canSeeIdea>[1]> = {}) => ({
  addedByUserId: ALEX,
  isPrivate: false,
  recipientUserId: null,
  ...over,
});

describe("who can see an idea", () => {
  it("shares ideas for children and people outside the family", () => {
    expect(canSeeIdea(JO, idea())).toBe(true);
  });
  it("hides an idea from the person it's for, but not from its author", () => {
    expect(canSeeIdea(JO, idea({ recipientUserId: JO }))).toBe(false);
    expect(canSeeIdea(ALEX, idea({ recipientUserId: JO }))).toBe(true);
  });
  it("shows a private idea to its author only", () => {
    expect(canSeeIdea(JO, idea({ isPrivate: true }))).toBe(false);
    expect(canSeeIdea(ALEX, idea({ isPrivate: true }))).toBe(true);
  });
  it("treats what you add to your own list as a wish others can see", () => {
    const wish = idea({ recipientUserId: ALEX });
    expect(canSeeIdea(ALEX, wish)).toBe(true);
    expect(canSeeIdea(JO, wish)).toBe(true);
  });
});

describe("a wish being bought stays secret", () => {
  const wish = { ...idea({ recipientUserId: ALEX }), status: "BOUGHT" as const };
  it("still looks like an idea to the person who wished for it", () => {
    expect(visibleStatus(ALEX, wish)).toBe("IDEA");
    expect(visibleStatus(JO, wish)).toBe("BOUGHT");
    expect(visibleStatus(ALEX, { ...wish, status: "GIVEN" })).toBe("GIVEN");
  });
  it("can be marked by others, who can't otherwise change it", () => {
    expect(canSetStatus(JO, wish)).toBe(true);
    expect(canSetStatus(ALEX, wish)).toBe(false);
    expect(canEditIdea(JO, wish)).toBe(false);
    expect(canEditIdea(ALEX, wish)).toBe(true);
  });
});

describe("birthdays", () => {
  it("matches the person's own birthday title only", () => {
    for (const t of ["Grandad's Birthday", "Grandad’s birthday", "grandads  Birthday", "Grandad birthday"]) {
      expect(isBirthdayTitleFor(t, "Grandad")).toBe(true);
    }
    expect(isBirthdayTitleFor("James' birthday", "James")).toBe(true);
    expect(isBirthdayTitleFor("Great Grandad's Birthday", "Grandad")).toBe(false);
    expect(isBirthdayTitleFor("Grandad's 80th Birthday", "Grandad")).toBe(false);
  });
  it("prefers a hand-made link, and ignores somber entries", () => {
    const o = (id: number, title: string, isSomber = false) => ({ id, title, type: "BIRTHDAY", isSomber });
    const all = [o(1, "Sam's Birthday"), o(2, "The big day")];
    expect(findBirthday({ name: "Sam", birthdayOccasionId: null }, all)?.id).toBe(1);
    expect(findBirthday({ name: "Sam", birthdayOccasionId: 2 }, all)?.id).toBe(2);
    expect(findBirthday({ name: "Gran", birthdayOccasionId: null }, [o(3, "Gran's Birthday", true)])).toBeNull();
  });
});

describe("dates", () => {
  const day = (iso: string) => DateTime.fromISO(iso, { zone: "Europe/London" });
  it("counts to this Christmas, including the day itself, then next year's", () => {
    expect(nextChristmas(day("2026-12-24"))).toEqual({ date: "2026-12-25", daysUntil: 1 });
    expect(nextChristmas(day("2026-12-25"))).toEqual({ date: "2026-12-25", daysUntil: 0 });
    expect(nextChristmas(day("2026-12-26"))).toEqual({ date: "2027-12-25", daysUntil: 364 });
    // Across the clocks changing.
    expect(nextChristmas(day("2026-07-01")).daysUntil).toBe(177);
  });
  it("files Christmas presents ticked off in January under the Christmas just gone", () => {
    expect(givenLabel("CHRISTMAS", "2027-01-03")).toBe("Christmas 2026");
    expect(givenLabel("CHRISTMAS", "2026-12-25")).toBe("Christmas 2026");
    expect(givenLabel("BIRTHDAY", "2027-01-03")).toBe("Birthday 2027");
    expect(givenLabel("ANY", "2027-01-03")).toBe("2027");
  });
  it("lists what's coming up, soonest first, without the viewer", () => {
    const person = (id: number, over = {}) => ({
      id,
      name: `P${id}`,
      isViewer: false,
      birthday: null as { daysUntil: number; date: string } | null,
      ideas: [
        { occasion: "ANY" as const, status: "IDEA" as const, givenOn: null },
        { occasion: "CHRISTMAS" as const, status: "BOUGHT" as const, givenOn: null },
        // Last year's, and one given early for this birthday.
        { occasion: "BIRTHDAY" as const, status: "GIVEN" as const, givenOn: "2025-11-20" },
        { occasion: "BIRTHDAY" as const, status: "GIVEN" as const, givenOn: "2026-11-09" },
      ],
      ...over,
    });
    const people = [
      person(1),
      person(2, { birthday: { daysUntil: 10, date: "2026-11-20" } }),
      person(3, { isViewer: true, birthday: { daysUntil: 1, date: "2026-11-11" } }),
    ];
    const up = upcomingGifts(people, { date: "2026-12-25", daysUntil: 45 });
    expect(up.map((u) => [u.person.id, u.occasion, u.ideas, u.bought])).toEqual([
      [2, "BIRTHDAY", 1, 1],
      [1, "CHRISTMAS", 1, 1],
      [2, "CHRISTMAS", 1, 1],
    ]);
    expect(upcomingGifts([person(1)], { date: "2027-12-25", daysUntil: 200 })).toEqual([]);
  });
});
