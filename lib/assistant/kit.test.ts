import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { applicableRules, ruleKitLine } from "@/lib/assistant/kit";

// The old kit_rules cases, now as family-scoped EVENT packing rules (docs/ASSISTANT_WEB.md D9).
const rule = (id: number, keyword: string, items: string[], extra: Partial<{ members: number[]; kind: "BRING" | "WEAR" }> = {}) => ({
  id,
  name: keyword,
  trigger: "EVENT" as const,
  matchKeywords: [keyword],
  daysOfWeek: [],
  activeDuringHoliday: false,
  active: true,
  items: items.map((text, order) => ({ text, kind: extra.kind ?? ("BRING" as const), order })),
  members: (extra.members ?? []).map((familyMemberId) => ({ familyMemberId })),
});

const rules = [
  rule(1, "swimming", ["swimming kit", "towel", "goggles"]),
  rule(2, "football", ["boots", "shin pads", "water bottle"]),
  rule(3, "pe", ["PE kit", "trainers"]),
  rule(4, "school trip", ["packed lunch"]),
];
const sam = [{ id: 1 }];
const ids = (title: string, list = rules) => applicableRules({ title, participants: sam }, list).map((r) => r.id);

describe("applicableRules / ruleKitLine (replacing matchKitRule)", () => {
  it("matches case-insensitively", () => expect(ids("Sam SWIMMING lesson")).toEqual([1]));
  it("matches multi-word keywords", () => expect(ids("School trip to the zoo")).toEqual([4]));
  it("matches whole words only", () => {
    expect(ids("Recipe club")).toEqual([]);
    expect(ids("PE day")).toEqual([3]);
  });
  it("applies every matching rule, in id order", () => expect(ids("Football then swimming")).toEqual([1, 2]));
  it("returns nothing when nothing matches", () => expect(ruleKitLine({ title: "Dentist", participants: sam }, rules)).toBeNull());

  it("joins the BRING items of all matching rules, de-duplicated", () => {
    const withBottle = [...rules, rule(5, "swimming", ["Water bottle", "towel"])];
    expect(ruleKitLine({ title: "Football and swimming", participants: sam }, withBottle)).toBe(
      "swimming kit, towel, goggles, boots, shin pads, water bottle"
    );
  });

  it("returns '' when a rule matches but has nothing to bring", () => {
    expect(ruleKitLine({ title: "Swimming", participants: sam }, [rule(1, "swimming", ["Swim kit"], { kind: "WEAR" })])).toBe("");
  });

  it("honours rule members: a rule for someone else doesn't apply", () => {
    const forMia = [rule(1, "swimming", ["towel"], { members: [2] })];
    expect(ruleKitLine({ title: "Swimming", participants: sam }, forMia)).toBeNull();
    // Household event (no participants): the rule's own members are targeted.
    expect(ruleKitLine({ title: "Swimming", participants: [] }, forMia)).toBe("towel");
  });

  it("skips inactive and WEEKDAYS rules", () => {
    expect(ids("Swimming", [{ ...rules[0], active: false }])).toEqual([]);
    expect(ids("Swimming", [{ ...rules[0], trigger: "WEEKDAYS" as never }])).toEqual([]);
  });
});
