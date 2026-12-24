import { DateTime } from "luxon";
import type { AssistantContext } from "@/lib/assistant/interpret";
import type { ToolCall } from "@/lib/assistant/tools";

/**
 * Code-level backstop for "never guess between candidates" (the prompt asks for this, but
 * small models don't always follow it): if one message would cancel or move two or more
 * *different* events with the same title -- "piano is cancelled this week" when Sam and Mia
 * both have piano -- ask which one instead, unless the parent said "both"/"all". Dates of
 * one repeating event share an id, so they never count as separate candidates.
 */

const BOTH = /\b(both|all|every|each)\b/i;

type Targeting = Extract<ToolCall, { name: "cancel_event" | "move_event" }>;

function normalise(title: string): string {
  return title.trim().toLowerCase();
}

export function ambiguousTargetsQuestion(
  calls: ToolCall[],
  events: AssistantContext["events"],
  timezone: string,
  text: string
): string | null {
  if (BOTH.test(text)) return null;

  const targeting = calls.filter((c): c is Targeting => c.name === "cancel_event" || c.name === "move_event");
  const idsByTitle = new Map<string, { title: string; ids: Map<number, string | undefined> }>();
  for (const call of targeting) {
    const event = events.find((e) => e.eventId === call.input.event_id);
    if (!event) continue; // unknown id: the resolver rejects it with its own message
    const key = normalise(event.title);
    const group = idsByTitle.get(key) ?? { title: event.title, ids: new Map() };
    group.ids.set(call.input.event_id, call.input.occurrence_date);
    idsByTitle.set(key, group);
  }

  for (const { title, ids } of Array.from(idsByTitle.values())) {
    if (ids.size < 2) continue;
    const options = Array.from(ids.entries()).map(([id, date]) => {
      const occurrences = events.filter((e) => e.eventId === id);
      const occurrence =
        (date && occurrences.find((e) => DateTime.fromJSDate(e.startAt, { zone: timezone }).toISODate() === date)) ||
        occurrences[0];
      const when = DateTime.fromJSDate(occurrence.startAt, { zone: timezone }).toFormat(
        occurrence.allDay ? "ccc d LLL" : "ccc d LLL HH:mm"
      );
      const who = occurrence.participants.length ? ` (${occurrence.participants.join(", ")})` : "";
      return `${when} ${occurrence.title}${who}`;
    });
    return `There's more than one ${title}. Which do you mean?\n${options
      .map((o, i) => `${i + 1}. ${o}`)
      .join("\n")}\n(Or say "both".)`;
  }
  return null;
}
