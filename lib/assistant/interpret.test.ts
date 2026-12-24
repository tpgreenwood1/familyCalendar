import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/calendar", () => ({ getFamilyTimezone: vi.fn(), listFamilyEventsInRange: vi.fn() }));

import { formatEventSpan, weekdayDates } from "@/lib/assistant/interpret";

describe("weekdayDates", () => {
  it("maps each weekday to the next such day after today (today's weekday -> next week)", () => {
    // Tue 15 Dec 2026, 09:00 London
    expect(weekdayDates(new Date("2026-12-15T09:00:00Z"), "Europe/London")).toEqual([
      "Monday = 2026-12-21",
      "Tuesday = 2026-12-22",
      "Wednesday = 2026-12-16",
      "Thursday = 2026-12-17",
      "Friday = 2026-12-18",
      "Saturday = 2026-12-19",
      "Sunday = 2026-12-20",
    ]);
  });

  it("uses the family's local date, not UTC, around midnight", () => {
    // 23:30 UTC on Sat 27 Jun 2026 is already Sun 28 Jun 00:30 in London (BST)
    const dates = weekdayDates(new Date("2026-06-27T23:30:00Z"), "Europe/London");
    expect(dates).toContain("Sunday = 2026-07-05");
    expect(dates).toContain("Monday = 2026-06-29");
  });
});

describe("formatEventSpan", () => {
  const tz = "Europe/London";
  it("shows the whole range of a multi-day all-day event (last day = day before endAt)", () => {
    expect(formatEventSpan(new Date("2026-12-24T00:00:00Z"), new Date("2026-12-28T00:00:00Z"), true, tz)).toBe(
      "Thu 24 Dec 2026 to Sun 27 Dec 2026 (all day, every day in that range)"
    );
  });
  it("shows a single all-day event as one day", () => {
    expect(formatEventSpan(new Date("2026-12-25T00:00:00Z"), new Date("2026-12-26T00:00:00Z"), true, tz)).toBe(
      "Fri 25 Dec 2026 (all day)"
    );
  });
  it("shows start-end for timed events, with dates when they cross midnight", () => {
    expect(formatEventSpan(new Date("2026-12-21T10:30:00Z"), new Date("2026-12-21T12:30:00Z"), false, tz)).toBe(
      "Mon 21 Dec 2026 10:30-12:30"
    );
    expect(formatEventSpan(new Date("2026-12-31T22:00:00Z"), new Date("2027-01-01T01:00:00Z"), false, tz)).toBe(
      "Thu 31 Dec 2026 22:00 to Fri 1 Jan 2027 01:00"
    );
  });
  it("uses local time in summer (BST)", () => {
    expect(formatEventSpan(new Date("2027-07-03T14:00:00Z"), new Date("2027-07-03T15:00:00Z"), false, tz)).toBe(
      "Sat 3 Jul 2027 15:00-16:00"
    );
  });
});
