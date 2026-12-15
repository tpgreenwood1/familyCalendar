import { describe, expect, it } from "vitest";
import { matchKitRule } from "@/lib/assistant/kit";

const rules = [
  { id: 1, match: "swimming", items: ["swimming kit", "towel", "goggles"] },
  { id: 2, match: "football", items: ["boots", "shin pads", "water bottle"] },
  { id: 3, match: "pe", items: ["PE kit", "trainers"] },
  { id: 4, match: "school trip", items: ["packed lunch"] },
];

describe("matchKitRule", () => {
  it("matches case-insensitively", () => expect(matchKitRule("Sam SWIMMING lesson", rules)?.id).toBe(1));
  it("matches multi-word keywords", () => expect(matchKitRule("School trip to the zoo", rules)?.id).toBe(4));
  it("matches whole words only", () => {
    expect(matchKitRule("Recipe club", rules)).toBeNull();
    expect(matchKitRule("PE day", rules)?.id).toBe(3);
  });
  it("returns the first matching rule", () => expect(matchKitRule("Football then swimming", rules)?.id).toBe(1));
  it("returns null when nothing matches", () => expect(matchKitRule("Dentist", rules)).toBeNull());
});
