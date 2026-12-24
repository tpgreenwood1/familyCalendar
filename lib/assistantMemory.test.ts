import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import {
  MEMORY_PROMPT_MAX_ENTRIES,
  matchPantry,
  selectMemoriesForPrompt,
} from "@/lib/assistantMemory";
import { assistantMemoryCreateSchema } from "@/lib/schemas";

type Category = "PERSON" | "PLACE" | "PANTRY" | "PREFERENCE" | "GENERAL";
const memory = (id: number, category: Category, text = `fact ${id}`, updated = id) => ({
  id,
  category,
  text,
  updatedAt: new Date(2026, 0, 1, 0, updated),
});

describe("selectMemoriesForPrompt (docs/ASSISTANT_WEB.md §7.3)", () => {
  it("keeps everything under the cap, in id order", () => {
    const result = selectMemoriesForPrompt([memory(3, "GENERAL"), memory(1, "PERSON")]);
    expect(result.memories.map((m) => m.id)).toEqual([1, 3]);
    expect(result.truncated).toBe(false);
    expect(result.nearlyFull).toBe(false);
  });

  it("past 100 entries keeps PERSON/PLACE, then the most recently updated", () => {
    const general = Array.from({ length: 110 }, (_, i) => memory(i + 1, "GENERAL"));
    const people = [memory(500, "PERSON", "Sam is in Year 3", 0), memory(501, "PLACE", "Swimming is at Riverside", 0)];
    const result = selectMemoriesForPrompt([...general, ...people]);
    expect(result.truncated).toBe(true);
    expect(result.memories).toHaveLength(MEMORY_PROMPT_MAX_ENTRIES);
    const ids = result.memories.map((m) => m.id);
    expect(ids).toContain(500);
    expect(ids).toContain(501);
    // The 98 newest GENERAL facts (ids 13..110) fill the rest; the oldest are dropped.
    expect(ids).not.toContain(12);
    expect(ids).toContain(13);
  });

  it("caps by size as well as count, and warns when nearly full", () => {
    const long = Array.from({ length: 90 }, (_, i) => memory(i + 1, "GENERAL", "x".repeat(200)));
    const result = selectMemoriesForPrompt(long);
    expect(result.truncated).toBe(true);
    expect(result.nearlyFull).toBe(true);
    expect(result.memories.reduce((sum, m) => sum + m.text.length, 0)).toBeLessThanOrEqual(16_000);
  });
});

describe("matchPantry", () => {
  const pantry = [{ text: "Olive oil" }, { text: "Salt" }, { text: "Onions" }];
  it("matches case-insensitively and ignoring spacing", () => expect(matchPantry("  olive   OIL ", pantry)).toBe("Olive oil"));
  it("ignores a plain plural", () => {
    expect(matchPantry("Onion", pantry)).toBe("Onions");
    expect(matchPantry("salts", pantry)).toBe("Salt");
  });
  it("doesn't match partial names", () => {
    expect(matchPantry("Sea salt", pantry)).toBeNull();
    expect(matchPantry("Oil", pantry)).toBeNull();
    expect(matchPantry("", pantry)).toBeNull();
  });
});

describe("assistantMemoryCreateSchema", () => {
  it("caps text at 200 characters and defaults the category", () => {
    expect(assistantMemoryCreateSchema.parse({ text: "  Sam is in Year 3  " })).toEqual({ text: "Sam is in Year 3", category: "GENERAL" });
    expect(assistantMemoryCreateSchema.safeParse({ text: "x".repeat(201) }).success).toBe(false);
    expect(assistantMemoryCreateSchema.safeParse({ text: "   " }).success).toBe(false);
  });
});
