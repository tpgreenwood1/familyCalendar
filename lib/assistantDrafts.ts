import type { ToolCall, ToolName } from "@/lib/assistant/tools";

/**
 * Client-safe helpers for the web assistant's review screen (components/AssistantChat.tsx).
 * No server imports: only types from the assistant libs.
 */

/** Most items one add_shopping_items call accepts (lib/assistant/tools.ts). */
const SHOPPING_CALL_MAX_ITEMS = 20;

/**
 * The apply request for the ticked drafts. Each shopping draft is one ingredient (so it can be
 * ticked on its own), but a recipe can have more ingredients than apply's 15-change cap, so
 * shopping rows are merged back into one call per recipe (chunks of 20) here. `draftIds[i]`
 * lists which drafts request entry i came from, so per-entry 422 errors map back to cards.
 */
export function buildApplyRequest(drafts: { id: string; call: ToolCall }[]): {
  calls: { call: ToolCall }[];
  draftIds: string[][];
} {
  const calls: { call: ToolCall }[] = [];
  const draftIds: string[][] = [];
  const shopping = new Map<string, { id: string; call: Extract<ToolCall, { name: "add_shopping_items" }> }[]>();

  for (const draft of drafts) {
    if (draft.call.name === "add_shopping_items") {
      const key = draft.call.input.from_recipe ?? "";
      shopping.set(key, [...(shopping.get(key) ?? []), { id: draft.id, call: draft.call }]);
      continue;
    }
    calls.push({ call: draft.call });
    draftIds.push([draft.id]);
  }

  for (const [recipe, group] of Array.from(shopping)) {
    for (let start = 0; start < group.length; ) {
      const chunk: typeof group = [];
      let itemCount = 0;
      while (start < group.length && itemCount + group[start].call.input.items.length <= SHOPPING_CALL_MAX_ITEMS) {
        itemCount += group[start].call.input.items.length;
        chunk.push(group[start++]);
      }
      if (chunk.length === 0) chunk.push(group[start++]); // an oversized single draft; the server reports it
      calls.push({
        call: {
          name: "add_shopping_items",
          input: { items: chunk.flatMap((d) => d.call.input.items), ...(recipe ? { from_recipe: recipe } : {}) },
        },
      });
      draftIds.push(chunk.map((d) => d.id));
    }
  }
  return { calls, draftIds };
}

export type DraftKind = "event" | "todo" | "shopping" | "packing" | "memory" | "gift" | "destructive";

export const DESTRUCTIVE_TOOLS: ReadonlySet<ToolName> = new Set<ToolName>([
  "cancel_event",
  "move_event",
  "remove_shopping_items",
  "delete_packing_rule",
  "forget",
  "remove_gift_idea",
]);

export function draftKind(call: ToolCall): DraftKind {
  if (DESTRUCTIVE_TOOLS.has(call.name)) return "destructive";
  switch (call.name) {
    case "add_event":
      return "event";
    case "add_todo":
      return "todo";
    case "add_shopping_items":
      return "shopping";
    case "save_packing_rule":
    case "add_packing_extras":
      return "packing";
    case "add_gift_ideas":
    case "update_gift_idea":
    case "save_birthday":
      return "gift";
    default:
      return "memory";
  }
}

const LINKS: Record<ToolName, { href: string; label: string } | null> = {
  add_event: { href: "/calendar", label: "Calendar" },
  cancel_event: { href: "/calendar", label: "Calendar" },
  move_event: { href: "/calendar", label: "Calendar" },
  add_shopping_items: { href: "/shopping", label: "Shopping list" },
  remove_shopping_items: { href: "/shopping", label: "Shopping list" },
  add_todo: { href: "/todo", label: "To-dos" },
  save_packing_rule: { href: "/packing/rules", label: "Packing rules" },
  delete_packing_rule: { href: "/packing/rules", label: "Packing rules" },
  add_packing_extras: { href: "/packing", label: "Packing" },
  remember: { href: "/assistant/memory", label: "Memory" },
  forget: { href: "/assistant/memory", label: "Memory" },
  add_gift_ideas: { href: "/gifts", label: "Gifts" },
  update_gift_idea: { href: "/gifts", label: "Gifts" },
  remove_gift_idea: { href: "/gifts", label: "Gifts" },
  save_birthday: { href: "/occasions", label: "Special occasions" },
  list_shopping: null,
  answer_question: null,
  ask_clarification: null,
};

/** Where to go to see what was just applied, one link per page. */
export function resultLinks(calls: ToolCall[]): { href: string; label: string }[] {
  const seen = new Set<string>();
  const out: { href: string; label: string }[] = [];
  for (const call of calls) {
    const link = LINKS[call.name];
    if (link && !seen.has(link.href)) {
      seen.add(link.href);
      out.push(link);
    }
  }
  return out;
}

/** Every query key an assistant apply or undo can affect (each page's own keys plus the
 * dashboard's, lib/useDashboardQueries.ts). Invalidating all of them is cheap. */
export const ASSISTANT_TOUCHED_QUERY_KEYS: string[][] = [
  ["calendar-events"],
  ["todos"],
  ["shopping-items"],
  ["packing"],
  ["packing-rules"],
  ["assistant-memories"],
  ["assistant-history"],
  ["gifts"],
  ["special-occasions"],
];
