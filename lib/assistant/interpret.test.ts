import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/calendar", () => ({ getFamilyTimezone: vi.fn(), listFamilyEventsInRange: vi.fn() }));

import { weekdayDates } from "@/lib/assistant/interpret";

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
