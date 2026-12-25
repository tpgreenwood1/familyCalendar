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
const memberName = z.string().min(1).max(50);
const memberNames = z.array(memberName).max(10);
const giftPerson = z.string().min(1).max(60);
const giftOccasion = z.enum(["any", "christmas", "birthday"]);
const packingText = z.string().min(1).max(100);
const packingTexts = z.array(packingText).max(30);
/** Lowercase weekday names rather than 0-6 numbers: models get names right far more often
 * than a Sunday-first numbering convention. resolve.ts maps them to Date#getDay(). */
export const WEEKDAY_NAMES = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"] as const;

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
    repeat: z
      .enum(["none", "daily", "weekly", "monthly"])
      .optional()
      .describe("How the event repeats; weekly = same weekday each week, monthly = same date each month. Defaults to none"),
    repeat_until: date
      .optional()
      .describe("Last date (inclusive) of a repeating event, e.g. from 'for six weeks'; omit if it repeats indefinitely"),
    notes: z
      .string()
      .max(500)
      .optional()
      .describe("Extra details such as booking references, seat numbers or what's needed; keep the title short"),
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
    from_recipe: z
      .string()
      .min(1)
      .max(100)
      .optional()
      .describe("Recipe name when the items are a recipe's ingredients, e.g. 'Lasagne'"),
  }),
  remove_shopping_items: z.object({
    item_ids: z.array(z.number().int().positive()).min(1).max(20),
  }),
  list_shopping: z.object({}),
  add_todo: z.object({
    text: z.string().min(1).max(200).describe("What needs doing, e.g. 'Return trip permission slip'"),
    member_names: memberNames
      .optional()
      .describe("Who it's for, exactly as listed. Omit for both parents (one shared to-do)"),
    due_date: date.optional().describe("Deadline, if there is one"),
    priority: z.boolean().optional().describe("true only if the parent says it's urgent or important"),
  }),
  save_packing_rule: z.object({
    name: z.string().min(1).max(60).describe("Rule name, usually the activity, e.g. 'Swimming' or 'School day'"),
    trigger: z
      .union([
        z.object({
          type: z.literal("event"),
          keywords: z
            .array(z.string().min(1).max(60))
            .max(10)
            .optional()
            .describe("Words matched against event titles; defaults to the rule name"),
        }),
        z.object({
          type: z.literal("weekdays"),
          days: z.array(z.enum(WEEKDAY_NAMES)).min(1).max(7),
        }),
      ])
      .describe(
        "event = applies on days with a calendar event whose title matches; weekdays = applies on fixed days (baseline items like a book bag)"
      ),
    member_names: memberNames
      .optional()
      .describe("Who it's for. Omit for an event rule to mean whoever the event is for; required for weekdays"),
    bring: packingTexts.optional().describe("Things to pack in the bag, e.g. 'Towel'"),
    wear: packingTexts.optional().describe("Things to wear, e.g. 'Swim kit under uniform'"),
    do: packingTexts.optional().describe("Things to do, e.g. 'Sign reading record'"),
    rule_id: z
      .number()
      .int()
      .positive()
      .optional()
      .describe("Id of the existing rule being updated; then give the complete new item lists, not just the changes"),
  }),
  delete_packing_rule: z.object({ rule_id: z.number().int().positive() }),
  add_packing_extras: z.object({
    date,
    member_names: memberNames.optional().describe("Who needs them, exactly as listed"),
    items: z
      .array(z.object({ text: packingText, kind: z.enum(["bring", "wear", "do"]) }))
      .min(1)
      .max(20),
    event_id: z.number().int().positive().optional().describe("The event these are for, if it's in the list"),
  }),
  remember: z.object({
    text: z.string().min(1).max(200).describe("The fact, short and self-contained, e.g. 'Sam is in Year 3 at St Mary's'. For pantry, just the item name"),
    category: z
      .enum(["person", "place", "pantry", "preference", "general"])
      .describe("pantry = something the household always has in stock"),
    member_name: memberName.optional().describe("The family member the fact is about, if any"),
  }),
  forget: z.object({ memory_id: z.number().int().positive() }),
  add_gift_ideas: z.object({
    person_name: giftPerson.describe("Who the gift is for: a family member exactly as listed, or anyone else, e.g. 'Grandad'"),
    ideas: z
      .array(
        z.object({
          text: z.string().min(1).max(200).describe("The gift, short, e.g. 'Bike gloves'"),
          notes: z.string().max(500).optional().describe("Size, colour, shop etc., if given"),
          link: z.string().max(500).optional().describe("Web link, only if given"),
          price: z.string().max(30).optional().describe("As said, e.g. '£25'"),
        })
      )
      .min(1)
      .max(20),
    occasion: giftOccasion.optional().describe("Only if the parent says which; otherwise omit (any time)"),
    private: z
      .boolean()
      .optional()
      .describe("true only if the parent says it's private, secret or just for them; nobody else in the family will see it"),
  }),
  update_gift_idea: z.object({
    idea_id: z.number().int().positive(),
    status: z.enum(["idea", "bought", "given"]).optional(),
    occasion: giftOccasion.optional(),
    private: z.boolean().optional(),
    text: z.string().min(1).max(200).optional(),
    notes: z.string().max(500).optional(),
    link: z.string().max(500).optional(),
    price: z.string().max(30).optional(),
  }),
  remove_gift_idea: z.object({ idea_id: z.number().int().positive() }),
  save_birthday: z.object({
    person_name: giftPerson.describe("Whose birthday it is: a family member exactly as listed, or anyone else"),
    birth_date: date.describe("Date of birth as YYYY-MM-DD, with the real birth year. If the year isn't given, ask for it"),
  }),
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
  "add_todo",
  "save_packing_rule",
  "delete_packing_rule",
  "add_packing_extras",
  "remember",
  "forget",
  "add_gift_ideas",
  "update_gift_idea",
  "remove_gift_idea",
  "save_birthday",
]);

const DESCRIPTIONS: Record<ToolName, string> = {
  add_event:
    "Add a new calendar event: a timed event (date + start_time), a single all-day event (date only), or a multi-day all-day event (date + end_date, e.g. 'the Smiths are staying 24th to 27th'). For a regular activity set repeat (and repeat_until if it ends).",
  cancel_event:
    "Cancel one event by id. For a repeating event use scope this_occurrence plus occurrence_date for a single date, or series only when the parent clearly means every future occurrence.",
  move_event: "Move one event (or one occurrence of a repeating event) to a new date and/or start time.",
  add_shopping_items:
    "Add items to the shared shopping list. 'Out of X' or 'we need X' means add X. For a recipe, one call with every ingredient name (no quantities) and from_recipe.",
  remove_shopping_items: "Remove items from the shopping list by id (e.g. once bought).",
  list_shopping: "Show the current shopping list.",
  add_todo:
    "Add a to-do: something a parent must do, e.g. return a form or pay for a trip, with due_date for a deadline. Omit member_names for both parents.",
  save_packing_rule:
    "Save or update a standing packing rule: what someone brings, wears or does on every matching day (e.g. swimming days). Update an existing rule (rule_id) rather than adding a second one with the same name.",
  delete_packing_rule: "Delete a packing rule by id. Only when the parent explicitly asks to delete or stop it.",
  add_packing_extras: "Add one-off things to bring, wear or do on one specific date, e.g. '£1 for the cake sale on Friday'.",
  remember:
    "Remember a stable household fact for future requests (a child's school year or class, a venue, something always in stock). Not for one-off details.",
  forget: "Forget a household fact by id. Only when the parent explicitly asks to forget it.",
  add_gift_ideas:
    "Save gift ideas for one person (family or anyone else), e.g. 'gift idea for grandad: bike gloves'. One call per person.",
  update_gift_idea: "Change one gift idea by id: mark it bought or given, or change its details, occasion or privacy.",
  remove_gift_idea: "Remove one gift idea by id. Only when the parent asks to remove it (use status bought/given once it's dealt with).",
  save_birthday: "Save or correct someone's birthday, e.g. 'grandad's birthday is 14 March 1950'.",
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
