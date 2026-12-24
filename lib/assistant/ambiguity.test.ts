import { describe, expect, it } from "vitest";
import { ambiguousTargetsQuestion } from "@/lib/assistant/ambiguity";
import type { ToolCall } from "@/lib/assistant/tools";

const at = (iso: string) => new Date(iso);
const events = [
  { eventId: 20, title: "Piano", startAt: at("2026-12-16T16:00:00Z"), endAt: at("2026-12-16T16:00:00Z"), allDay: false, recurrence: "none", participants: ["Sam"] },
  { eventId: 21, title: "Piano", startAt: at("2026-12-18T17:00:00Z"), endAt: at("2026-12-18T17:00:00Z"), allDay: false, recurrence: "none", participants: ["Mia"] },
  { eventId: 9, title: "Football", startAt: at("2026-12-19T10:00:00Z"), endAt: at("2026-12-19T10:00:00Z"), allDay: false, recurrence: "weekly", participants: ["Sam"] },
  { eventId: 9, title: "Football", startAt: at("2026-12-26T10:00:00Z"), endAt: at("2026-12-26T10:00:00Z"), allDay: false, recurrence: "weekly", participants: ["Sam"] },
];
const cancel = (id: number, date?: string): ToolCall => ({
  name: "cancel_event",
  input: { event_id: id, scope: "this_occurrence", ...(date ? { occurrence_date: date } : {}) },
});

describe("ambiguousTargetsQuestion", () => {
  it("asks when one message hits two different same-named events", () => {
    const q = ambiguousTargetsQuestion([cancel(20), cancel(21)], events, "Europe/London", "piano is cancelled this week");
    expect(q).toBe(
      "There's more than one Piano. Which do you mean?\n1. Wed 16 Dec 16:00 Piano (Sam)\n2. Fri 18 Dec 17:00 Piano (Mia)\n(Or say \"both\".)"
    );
  });

  it("lets the parent say both", () => {
    expect(ambiguousTargetsQuestion([cancel(20), cancel(21)], events, "Europe/London", "cancel both pianos")).toBeNull();
  });

  it("doesn't treat dates of one repeating event as different events", () => {
    expect(
      ambiguousTargetsQuestion([cancel(9, "2026-12-19"), cancel(9, "2026-12-26")], events, "Europe/London", "no football")
    ).toBeNull();
  });

  it("ignores single targets, adds and unknown ids", () => {
    expect(ambiguousTargetsQuestion([cancel(20)], events, "Europe/London", "Sam's piano is off")).toBeNull();
    expect(ambiguousTargetsQuestion([cancel(999), cancel(998)], events, "Europe/London", "x")).toBeNull();
    expect(
      ambiguousTargetsQuestion([{ name: "add_shopping_items", input: { items: [{ name: "Milk" }] } }], events, "Europe/London", "milk")
    ).toBeNull();
  });
});
