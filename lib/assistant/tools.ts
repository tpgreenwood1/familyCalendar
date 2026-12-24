import { z } from "zod";
import type OpenAI from "openai";

/**
 * The only things the assistant can do (docs/ASSISTANT.md §2). No free SQL, no bulk
 * operations: every mutating tool names specific ids the model was shown, and each call is
 * validated here before anything is resolved or executed.
 */

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe("Date as YYYY-MM-DD (Europe/London)");
const time = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/)
  .describe("Time as HH:mm, 24-hour (Europe/London)");
const scope = z
  .enum(["this_occurrence", "series"])
  .describe("this_occurrence = only the dated occurrence; series = every occurrence of a repeating event");

export const toolInputSchemas = {
  add_event: z.object({
    title: z.string().min(1).max(100).describe("Short event title, e.g. 'Dentist'"),
    date,
    start_time: time.optional().describe("Omit for an all-day event"),
    end_date: date
      .optional()
      .describe("Last day (inclusive) of a multi-day all-day event, e.g. a trip or visit; omit for one day. Not with start_time"),
    duration_minutes: z.number().int().min(5).max(1440).optional().describe("Defaults to 60"),
    participant_names: z
      .array(z.string().min(1).max(50))
      .max(10)
      .optional()
      .describe("Family member names the event is for, exactly as listed"),
    location: z.string().max(200).optional(),
  }),
  cancel_event: z.object({
    event_id: z.number().int().positive(),
    scope,
    occurrence_date: date.optional().describe("Required for this_occurrence of a repeating event"),
  }),
  move_event: z.object({
    event_id: z.number().int().positive(),
    scope,
    occurrence_date: date.optional().describe("Date of the occurrence being moved"),
    new_date: date.optional().describe("Omit to keep the same day"),
    new_start_time: time.optional().describe("Omit to keep the same time"),
  }),
  add_shopping_items: z.object({
    items: z
      .array(
        z.object({
          name: z.string().min(1).max(60).describe("Item name, singular where natural, e.g. 'Bread'"),
          category: z.enum(["GROCERIES", "OTHER"]).optional().describe("GROCERIES (default) or OTHER"),
        })
      )
      .min(1)
      .max(20),
  }),
  remove_shopping_items: z.object({
    item_ids: z.array(z.number().int().positive()).min(1).max(20),
  }),
  list_shopping: z.object({}),
  answer_question: z.object({
    answer: z.string().min(1).max(1500).describe("Brief answer in UK English"),
  }),
  ask_clarification: z.object({
    question: z.string().min(1).max(500),
    options: z.array(z.string().min(1).max(120)).max(6).optional().describe("Candidate choices, if any"),
  }),
} as const;

export type ToolName = keyof typeof toolInputSchemas;
export type ToolInput<N extends ToolName> = z.infer<(typeof toolInputSchemas)[N]>;
export type ToolCall = { [N in ToolName]: { name: N; input: ToolInput<N> } }[ToolName];

export const MUTATING_TOOLS: ReadonlySet<ToolName> = new Set<ToolName>([
  "add_event",
  "cancel_event",
  "move_event",
  "add_shopping_items",
  "remove_shopping_items",
]);

const DESCRIPTIONS: Record<ToolName, string> = {
  add_event:
    "Add a new one-off calendar event: a timed event (date + start_time), a single all-day event (date only), or a multi-day all-day event (date + end_date, e.g. 'the Smiths are staying 24th to 27th').",
  cancel_event:
    "Cancel one event by id. For a repeating event use scope this_occurrence plus occurrence_date for a single date, or series only when the parent clearly means every future occurrence.",
  move_event: "Move one event (or one occurrence of a repeating event) to a new date and/or start time.",
  add_shopping_items: "Add items to the shared shopping list. 'Out of X' or 'we need X' means add X.",
  remove_shopping_items: "Remove items from the shopping list by id (e.g. once bought).",
  list_shopping: "Show the current shopping list.",
  answer_question: "Reply with an answer, e.g. what's on the calendar, or to decline a request you can't do.",
  ask_clarification:
    "Ask the parent to choose when a request is ambiguous (e.g. two events could match). List the candidates as options. Never guess between candidates.",
};

function parametersFor(name: ToolName): Record<string, unknown> {
  // Drop "$schema": function parameters are a plain JSON Schema object.
  const schema = z.toJSONSchema(toolInputSchemas[name], { target: "draft-7" }) as Record<string, unknown>;
  delete schema.$schema;
  return schema;
}

/** OpenAI Chat Completions function tools. Not `strict`: strict mode needs every field
 * required, and the inputs are validated with zod in parseToolCall anyway. */
export const llmTools: OpenAI.Chat.Completions.ChatCompletionFunctionTool[] = (
  Object.keys(toolInputSchemas) as ToolName[]
).map((name) => ({
  type: "function",
  function: { name, description: DESCRIPTIONS[name], parameters: parametersFor(name) },
}));

/** Validates a raw tool call; null if the model produced an unknown tool or bad input. */
export function parseToolCall(name: string, input: unknown): ToolCall | null {
  if (!(name in toolInputSchemas)) return null;
  const parsed = toolInputSchemas[name as ToolName].safeParse(input);
  return parsed.success ? ({ name, input: parsed.data } as ToolCall) : null;
}
