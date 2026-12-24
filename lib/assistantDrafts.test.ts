import { describe, expect, it } from "vitest";
import type { ToolCall } from "@/lib/assistant/tools";
import { buildApplyRequest, draftKind, resultLinks } from "@/lib/assistantDrafts";

const item = (name: string, from_recipe?: string): ToolCall => ({
  name: "add_shopping_items",
  input: { items: [{ name }], ...(from_recipe ? { from_recipe } : {}) },
});
const event: ToolCall = { name: "add_event", input: { title: "Dinner", date: "2027-01-03" } };

describe("buildApplyRequest", () => {
  it("merges one-ingredient drafts back into one call per recipe, mapping entries to drafts", () => {
    const req = buildApplyRequest([
      { id: "a", call: item("Mince", "Lasagne") },
      { id: "e", call: event },
      { id: "b", call: item("Onions", "Lasagne") },
      { id: "c", call: item("Milk") },
    ]);
    expect(req.calls).toEqual([
      { call: event },
      { call: { name: "add_shopping_items", input: { items: [{ name: "Mince" }, { name: "Onions" }], from_recipe: "Lasagne" } } },
      { call: { name: "add_shopping_items", input: { items: [{ name: "Milk" }] } } },
    ]);
    expect(req.draftIds).toEqual([["e"], ["a", "b"], ["c"]]);
  });

  it("chunks a long recipe into calls of at most 20 items", () => {
    const drafts = Array.from({ length: 25 }, (_, i) => ({ id: `d${i}`, call: item(`Item ${i}`, "Big") }));
    const req = buildApplyRequest(drafts);
    expect(req.calls).toHaveLength(2);
    expect(req.draftIds.map((ids) => ids.length)).toEqual([20, 5]);
  });
});

describe("draftKind / resultLinks", () => {
  it("marks destructive tools", () => {
    expect(draftKind({ name: "forget", input: { memory_id: 1 } })).toBe("destructive");
    expect(draftKind(event)).toBe("event");
  });
  it("gives one link per page", () => {
    expect(resultLinks([event, event, item("Milk")]).map((l) => l.href)).toEqual(["/calendar", "/shopping"]);
  });
});
