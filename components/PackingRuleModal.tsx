"use client";

import { useState } from "react";
import type { PackingRuleDTO, PackingKind } from "@/lib/packing";
import type { RosterMember } from "@/lib/rosterMember";
import MemberChips from "@/components/MemberChips";

/** What POST/PATCH /api/packing/rules take (lib/schemas.ts#packingRuleSchema). */
export type PackingRulePayload = {
  name: string;
  trigger: "EVENT" | "WEEKDAYS";
  matchKeywords: string[];
  daysOfWeek: number[];
  activeDuringHoliday: boolean;
  reminderLeadMinutes: number | null;
  active: boolean;
  memberIds: number[];
  items: { text: string; kind: PackingKind }[];
};

/** Starting values for a new rule, e.g. from an "Add one" prompt (docs/ASSISTANT_WEB.md §6.3). */
export type PackingRulePrefill = {
  name?: string;
  memberIds?: number[];
  items?: { text: string; kind: PackingKind }[];
};

const DAY_LABELS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const SCHOOL_DAYS = [1, 2, 3, 4, 5];

export const KIND_SECTIONS: { kind: PackingKind; label: string; icon: string; placeholder: string }[] = [
  { kind: "BRING", label: "Bring", icon: "🎒", placeholder: "e.g. Towel" },
  { kind: "WEAR", label: "Wear", icon: "👕", placeholder: "e.g. Swim kit under uniform" },
  { kind: "DO", label: "Do", icon: "✏️", placeholder: "e.g. Sign reading record" },
];

type ItemDraft = { key: number; text: string; kind: PackingKind };

let nextKey = 1;
const draft = (text: string, kind: PackingKind): ItemDraft => ({ key: nextKey++, text, kind });

export default function PackingRuleModal({
  rule,
  prefill,
  members,
  onClose,
  onSave,
  onDelete,
}: {
  rule?: PackingRuleDTO;
  prefill?: PackingRulePrefill;
  members: RosterMember[];
  onClose: () => void;
  /** Resolves to an error message, or null on success. */
  onSave: (payload: PackingRulePayload, ruleId?: number) => Promise<string | null>;
  onDelete?: (ruleId: number) => Promise<string | null>;
}) {
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const [name, setName] = useState(rule?.name ?? prefill?.name ?? "");
  const [trigger, setTrigger] = useState<PackingRulePayload["trigger"]>(rule?.trigger ?? "EVENT");
  const [keywords, setKeywords] = useState(
    rule ? rule.matchKeywords.join(", ") : prefill?.name ?? ""
  );
  const [daysOfWeek, setDaysOfWeek] = useState<number[]>(
    rule && rule.trigger === "WEEKDAYS" ? rule.daysOfWeek : SCHOOL_DAYS
  );
  const [activeDuringHoliday, setActiveDuringHoliday] = useState(rule?.activeDuringHoliday ?? false);
  const [memberIds, setMemberIds] = useState<number[]>(rule?.memberIds ?? prefill?.memberIds ?? []);
  const [active, setActive] = useState(rule?.active ?? true);
  const [items, setItems] = useState<ItemDraft[]>(() => {
    const initial = rule?.items ?? prefill?.items ?? [];
    return initial.length ? initial.map((i) => draft(i.text, i.kind)) : [draft("", "BRING")];
  });

  function toggleDay(day: number) {
    setDaysOfWeek((prev) => (prev.includes(day) ? prev.filter((d) => d !== day) : [...prev, day]));
  }

  function updateItem(key: number, text: string) {
    setItems((prev) => prev.map((it) => (it.key === key ? { ...it, text } : it)));
  }

  function removeItem(key: number) {
    setItems((prev) => prev.filter((it) => it.key !== key));
  }

  function addItem(kind: PackingKind) {
    setItems((prev) => [...prev, draft("", kind)]);
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);

    if (!name.trim()) return setError("Name is required");
    if (trigger === "WEEKDAYS" && daysOfWeek.length === 0) return setError("Select at least one day");
    if (trigger === "WEEKDAYS" && memberIds.length === 0) return setError("Choose who this is for");
    const cleanItems = items
      .map((it) => ({ text: it.text.trim(), kind: it.kind }))
      .filter((it) => it.text);
    if (cleanItems.length === 0) return setError("Add at least one item");

    // Items go in kind order so BRING/WEAR/DO each keep their on-screen order.
    const ordered = KIND_SECTIONS.flatMap((s) => cleanItems.filter((it) => it.kind === s.kind));
    const payload: PackingRulePayload = {
      name: name.trim(),
      trigger,
      matchKeywords:
        trigger === "EVENT"
          ? keywords
              .split(",")
              .map((k) => k.trim())
              .filter(Boolean)
          : [],
      daysOfWeek: trigger === "WEEKDAYS" ? daysOfWeek : [],
      activeDuringHoliday,
      // PATCH is a full replace -- carry over the lead time migrated from kit_rules.
      reminderLeadMinutes: rule?.reminderLeadMinutes ?? null,
      active,
      memberIds,
      items: ordered,
    };

    setSaving(true);
    const message = await onSave(payload, rule?.id);
    setSaving(false);
    if (message) setError(message);
    else onClose();
  }

  async function handleDelete() {
    if (!rule || !onDelete) return;
    if (!window.confirm(`Delete the "${rule.name}" packing rule?`)) return;
    setSaving(true);
    const message = await onDelete(rule.id);
    setSaving(false);
    if (message) setError(message);
    else onClose();
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 px-4" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="packing-rule-title"
        className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-2xl bg-gray-900 p-6"
        onClick={(e) => e.stopPropagation()}
      >
        <form onSubmit={handleSubmit} className="flex flex-col gap-5">
          <h2 id="packing-rule-title" className="text-2xl font-medium text-white">
            {rule ? "Edit packing rule" : "New packing rule"}
          </h2>

          <label className="flex flex-col gap-2 text-sm text-gray-400">
            Name
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. Swimming"
              autoFocus
              className="rounded-lg bg-gray-800 px-4 py-3 text-lg text-white placeholder-gray-500 focus:outline-none focus:ring-2 focus:ring-gray-500"
            />
          </label>

          <fieldset>
            <legend className="mb-2 text-sm text-gray-400">When does it apply?</legend>
            <div className="flex flex-wrap gap-2">
              {(
                [
                  { value: "EVENT", label: "📅 On matching events" },
                  { value: "WEEKDAYS", label: "🗓️ On set weekdays" },
                ] as const
              ).map((option) => (
                <button
                  key={option.value}
                  type="button"
                  aria-pressed={trigger === option.value}
                  onClick={() => setTrigger(option.value)}
                  className={`rounded-lg px-3 py-2 text-sm ${
                    trigger === option.value ? "bg-gray-600 text-white" : "bg-gray-800 text-gray-500 hover:text-white"
                  }`}
                >
                  {option.label}
                </button>
              ))}
            </div>
          </fieldset>

          {trigger === "EVENT" ? (
            <label className="flex flex-col gap-2 text-sm text-gray-400">
              Event titles containing (comma-separated)
              <input
                type="text"
                value={keywords}
                onChange={(e) => setKeywords(e.target.value)}
                placeholder={name.trim() || "e.g. swimming, swim"}
                className="rounded-lg bg-gray-800 px-4 py-2 text-white placeholder-gray-500 focus:outline-none focus:ring-2 focus:ring-gray-500"
              />
              <span className="text-xs text-gray-500">Whole words, any case. Leave empty to match the rule&apos;s name.</span>
            </label>
          ) : (
            <div className="flex flex-col gap-3">
              <fieldset>
                <legend className="mb-2 text-sm text-gray-400">Days</legend>
                <div className="flex flex-wrap gap-2">
                  {DAY_LABELS.map((label, day) => (
                    <button
                      key={day}
                      type="button"
                      aria-pressed={daysOfWeek.includes(day)}
                      onClick={() => toggleDay(day)}
                      className={`rounded-lg px-3 py-2 text-sm ${
                        daysOfWeek.includes(day) ? "bg-gray-600 text-white" : "bg-gray-800 text-gray-500 hover:text-white"
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </fieldset>
              <label className="flex items-center gap-2 text-sm text-gray-300">
                <input
                  type="checkbox"
                  checked={activeDuringHoliday}
                  onChange={(e) => setActiveDuringHoliday(e.target.checked)}
                  className="h-5 w-5 accent-gray-500"
                />
                Keep this rule during holiday mode
              </label>
            </div>
          )}

          <fieldset>
            <legend className="mb-2 text-sm text-gray-400">Who is it for?</legend>
            <MemberChips members={members} selected={memberIds} onChange={setMemberIds} />
            {trigger === "EVENT" && (
              <p className="mt-2 text-xs text-gray-500">
                {memberIds.length === 0
                  ? "Nobody picked: it applies to whoever the event is for."
                  : "Only these people, when they're on the event (or for events with nobody on them)."}
              </p>
            )}
          </fieldset>

          {KIND_SECTIONS.map((section) => {
            const sectionItems = items.filter((it) => it.kind === section.kind);
            return (
              <fieldset key={section.kind}>
                <legend className="mb-2 text-sm text-gray-400">
                  {section.icon} {section.label}
                </legend>
                <div className="flex flex-col gap-2">
                  {sectionItems.map((item) => (
                    <div key={item.key} className="flex items-center gap-2">
                      <input
                        type="text"
                        value={item.text}
                        onChange={(e) => updateItem(item.key, e.target.value)}
                        placeholder={section.placeholder}
                        aria-label={`${section.label} item`}
                        className="min-w-0 flex-1 rounded-lg bg-gray-800 px-4 py-2 text-white placeholder-gray-500 focus:outline-none focus:ring-2 focus:ring-gray-500"
                      />
                      <button
                        type="button"
                        onClick={() => removeItem(item.key)}
                        aria-label={`Remove ${item.text || "item"}`}
                        className="shrink-0 rounded-lg px-3 py-2 text-sm text-gray-400 hover:bg-gray-800 hover:text-white"
                      >
                        Remove
                      </button>
                    </div>
                  ))}
                </div>
                <button
                  type="button"
                  onClick={() => addItem(section.kind)}
                  className="mt-2 text-sm text-gray-400 hover:text-white"
                >
                  + Add {section.label.toLowerCase()} item
                </button>
              </fieldset>
            );
          })}

          {rule && (
            <label className="flex items-center gap-2 text-white">
              <input
                type="checkbox"
                checked={active}
                onChange={(e) => setActive(e.target.checked)}
                className="h-5 w-5 accent-gray-500"
              />
              Active
            </label>
          )}

          <div className="mt-2 flex gap-3">
            <button
              type="submit"
              disabled={saving}
              className="rounded-lg bg-gray-700 px-6 py-3 text-lg text-white hover:bg-gray-600 disabled:opacity-50"
            >
              Save
            </button>
            {rule && onDelete && (
              <button
                type="button"
                onClick={handleDelete}
                disabled={saving}
                className="rounded-lg px-6 py-3 text-lg text-gray-400 hover:bg-gray-800 hover:text-white disabled:opacity-50"
              >
                Delete
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="ml-auto rounded-lg px-6 py-3 text-lg text-gray-400 hover:bg-gray-800 hover:text-white"
            >
              Cancel
            </button>
          </div>

          {error && (
            <p role="alert" className="text-sm text-red-400">
              {error}
            </p>
          )}
        </form>
      </div>
    </div>
  );
}
