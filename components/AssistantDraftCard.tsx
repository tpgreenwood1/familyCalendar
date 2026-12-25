"use client";

import { useState, type ReactNode } from "react";
import type { Draft } from "@/lib/assistant/web";
import type { ToolCall } from "@/lib/assistant/tools";
import type { RosterMember } from "@/lib/rosterMember";
import { draftKind, type DraftKind } from "@/lib/assistantDrafts";
import MemberChips from "@/components/MemberChips";

/** A draft on the review screen: the server's Draft plus client-only state. */
export type ClientDraft = Draft & {
  /** Changed since the server resolved it: its summary/warnings may be stale until apply re-checks. */
  edited: boolean;
  /** Problems the apply step reported for this draft (422). */
  errors: string[];
};

type Input = Record<string, unknown>;

const KIND_STYLE: Record<DraftKind, { icon: string; label: string; border: string }> = {
  event: { icon: "📅", label: "Calendar event", border: "border-sky-500/40" },
  todo: { icon: "✅", label: "To-do", border: "border-emerald-500/40" },
  shopping: { icon: "🛒", label: "Shopping", border: "border-amber-500/40" },
  packing: { icon: "🎒", label: "Packing", border: "border-violet-500/40" },
  memory: { icon: "🧠", label: "Remember", border: "border-pink-500/40" },
  gift: { icon: "🎁", label: "Gifts & birthdays", border: "border-rose-400/40" },
  destructive: { icon: "🗑", label: "Removes or changes existing data", border: "border-red-500/70" },
};

/** Calls that only name an existing row: there's nothing useful to edit before applying. */
const NOT_EDITABLE: ReadonlySet<string> = new Set([
  "remove_shopping_items",
  "forget",
  "delete_packing_rule",
  "update_gift_idea",
  "remove_gift_idea",
]);

export function isForcedOff(draft: ClientDraft): boolean {
  return !draft.edited && draft.warnings.some((w) => w.blocking);
}

export default function AssistantDraftCard({
  draft,
  members,
  onChange,
  onDismiss,
  onAlwaysHave,
}: {
  draft: ClientDraft;
  members: RosterMember[];
  onChange: (draft: ClientDraft) => void;
  onDismiss: () => void;
  onAlwaysHave?: (name: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const kind = draftKind(draft.call);
  const style = KIND_STYLE[kind];
  const forcedOff = isForcedOff(draft);
  const checked = draft.selected && !forcedOff;
  const editable = !NOT_EDITABLE.has(draft.call.name);
  const recipe = draft.call.name === "add_shopping_items" ? draft.call.input.from_recipe : undefined;
  const shoppingName = draft.call.name === "add_shopping_items" ? draft.call.input.items[0]?.name : undefined;

  function setInput(patch: Input) {
    const input: Input = { ...(draft.call.input as Input), ...patch };
    for (const key of Object.keys(input)) {
      if (input[key] === undefined || input[key] === "") delete input[key];
    }
    onChange({ ...draft, call: { ...draft.call, input } as ToolCall, edited: true, errors: [] });
  }

  return (
    <li className={`rounded-xl border bg-gray-900 p-4 ${style.border}`}>
      <div className="flex items-start gap-3">
        <input
          type="checkbox"
          aria-label="Apply this change"
          className="mt-1 h-5 w-5 shrink-0 accent-sky-500"
          checked={checked}
          disabled={forcedOff}
          onChange={(e) => onChange({ ...draft, selected: e.target.checked })}
        />
        <div className="min-w-0 flex-1">
          <p className="text-xs uppercase tracking-wide text-gray-500">
            <span aria-hidden="true">{style.icon}</span> {style.label}
            {recipe ? ` · From: ${recipe}` : ""}
            {draft.edited && <span className="ml-2 rounded bg-gray-700 px-1.5 py-0.5 normal-case text-gray-300">edited</span>}
          </p>
          <p className={`mt-1 ${kind === "destructive" ? "text-red-200" : "text-white"}`}>
            {draft.edited ? describeEdited(draft.call) : draft.summary}
          </p>

          {draft.warnings.length > 0 && (
            <ul className="mt-2 space-y-1 text-sm">
              {draft.warnings.map((w, i) => (
                <li
                  key={i}
                  className={
                    w.blocking ? (draft.edited ? "text-gray-400 line-through" : "text-red-400") : "text-amber-300"
                  }
                >
                  {w.blocking ? "⚠ " : "• "}
                  {w.text}
                </li>
              ))}
              {draft.edited && draft.warnings.some((w) => w.blocking) && (
                <li className="text-gray-400">Edited: this is checked again when you apply.</li>
              )}
            </ul>
          )}
          {draft.errors.length > 0 && (
            <ul className="mt-2 space-y-1 text-sm text-red-400">
              {draft.errors.map((e, i) => (
                <li key={i}>✖ {e}</li>
              ))}
            </ul>
          )}

          <div className="mt-2 flex flex-wrap gap-3 text-sm">
            {editable && (
              <button type="button" className="text-sky-400 hover:text-sky-300" onClick={() => setEditing((v) => !v)}>
                {editing ? "Done editing" : "Edit"}
              </button>
            )}
            {shoppingName && onAlwaysHave && (
              <button type="button" className="text-gray-400 hover:text-white" onClick={() => onAlwaysHave(shoppingName)}>
                We always have this
              </button>
            )}
            <button type="button" className="text-gray-500 hover:text-white" onClick={onDismiss}>
              Dismiss
            </button>
          </div>

          {editing && editable && (
            <div className="mt-3 space-y-3 rounded-lg bg-gray-950/60 p-3">
              <DraftEditor call={draft.call} members={members} setInput={setInput} />
            </div>
          )}
        </div>
      </div>
    </li>
  );
}

/** A plain description of an edited call; the authoritative summary comes back from apply. */
function describeEdited(call: ToolCall): string {
  switch (call.name) {
    case "add_event": {
      const i = call.input;
      const who = i.participant_names?.length ? ` for ${i.participant_names.join(", ")}` : "";
      const repeat = i.repeat && i.repeat !== "none" ? `, repeats ${i.repeat}${i.repeat_until ? ` until ${i.repeat_until}` : ""}` : "";
      return `Add ${i.title} on ${i.date}${i.start_time ? ` at ${i.start_time}` : " (all day)"}${who}${repeat}`;
    }
    case "add_todo":
      return `To-do: ${call.input.text}${call.input.member_names?.length ? ` for ${call.input.member_names.join(", ")}` : " (both parents)"}${call.input.due_date ? `, due ${call.input.due_date}` : ""}`;
    case "add_shopping_items":
      return `Add ${call.input.items.map((i) => i.name).join(", ")} to the shopping list`;
    case "save_packing_rule":
      return `Packing rule "${call.input.name}"`;
    case "add_packing_extras":
      return `Packing for ${call.input.date}: ${call.input.items.map((i) => `${i.kind} ${i.text}`).join(", ")}`;
    case "remember":
      return `Remember: ${call.input.text}`;
    case "add_gift_ideas":
      return `Gift ideas for ${call.input.person_name}: ${call.input.ideas.map((i) => i.text).join(", ")}${
        call.input.occasion && call.input.occasion !== "any" ? `, for ${call.input.occasion === "christmas" ? "Christmas" : "their birthday"}` : ""
      }${call.input.private ? ", private to you" : ""}`;
    case "save_birthday":
      return `Birthday for ${call.input.person_name}: ${call.input.birth_date}`;
    case "cancel_event":
      return `Cancel event (${call.input.scope === "series" ? "every occurrence" : "this one"})`;
    case "move_event":
      return `Move event${call.input.new_date ? ` to ${call.input.new_date}` : ""}${call.input.new_start_time ? ` at ${call.input.new_start_time}` : ""}`;
    default:
      return call.name;
  }
}

// ---------------------------------------------------------------------------------------
// Field editors. They write straight back into draft.call.input; no free JSON.
// ---------------------------------------------------------------------------------------

const inputClass = "w-full rounded-md border border-gray-700 bg-gray-800 px-2 py-1.5 text-sm text-white";

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="block text-sm">
      <span className="mb-1 block text-gray-400">{label}</span>
      {children}
    </label>
  );
}

function TextInput({ value, onChange, maxLength, type = "text" }: { value: unknown; onChange: (v: string | undefined) => void; maxLength?: number; type?: string }) {
  return (
    <input
      type={type}
      className={inputClass}
      value={typeof value === "string" ? value : ""}
      maxLength={maxLength}
      onChange={(e) => onChange(e.target.value || undefined)}
    />
  );
}

/** Roster chips <-> the call's member names (names are what the tools take). */
function MemberPicker({
  members,
  names,
  onChange,
  single,
}: {
  members: RosterMember[];
  names: string[] | undefined;
  onChange: (names: string[] | undefined) => void;
  single?: boolean;
}) {
  const wanted = (names ?? []).map((n) => n.trim().toLowerCase());
  const selected = members
    .filter((m) => wanted.includes(m.name.toLowerCase()) || wanted.includes(m.name.toLowerCase().split(/\s+/)[0]))
    .map((m) => m.id);
  return (
    <MemberChips
      members={members}
      selected={selected}
      onChange={(ids) => {
        const next = single ? ids.filter((id) => !selected.includes(id)).slice(0, 1) : ids;
        const picked = members.filter((m) => next.includes(m.id)).map((m) => m.name);
        onChange(picked.length ? picked : undefined);
      }}
    />
  );
}

function ItemListEditor({ items, onChange }: { items: string[] | undefined; onChange: (items: string[] | undefined) => void }) {
  const [draft, setDraft] = useState("");
  const list = items ?? [];
  function add() {
    const text = draft.trim();
    if (!text) return;
    onChange([...list, text]);
    setDraft("");
  }
  return (
    <div>
      <ul className="flex flex-wrap gap-2">
        {list.map((item, i) => (
          <li key={`${item}-${i}`} className="flex items-center gap-1 rounded-full bg-gray-800 px-3 py-1 text-sm text-white">
            {item}
            <button
              type="button"
              aria-label={`Remove ${item}`}
              className="text-gray-400 hover:text-white"
              onClick={() => {
                const next = list.filter((_, j) => j !== i);
                onChange(next.length ? next : undefined);
              }}
            >
              ×
            </button>
          </li>
        ))}
      </ul>
      <div className="mt-2 flex gap-2">
        <input
          className={inputClass}
          value={draft}
          maxLength={100}
          placeholder="Add an item"
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              add();
            }
          }}
        />
        <button type="button" className="rounded-md bg-gray-700 px-3 text-sm text-white hover:bg-gray-600" onClick={add}>
          Add
        </button>
      </div>
    </div>
  );
}

const WEEKDAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"] as const;

function DraftEditor({
  call,
  members,
  setInput,
}: {
  call: ToolCall;
  members: RosterMember[];
  setInput: (patch: Input) => void;
}) {
  switch (call.name) {
    case "add_event": {
      const i = call.input;
      return (
        <>
          <Field label="Title">
            <TextInput value={i.title} maxLength={100} onChange={(v) => setInput({ title: v })} />
          </Field>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <Field label="Date">
              <TextInput type="date" value={i.date} onChange={(v) => setInput({ date: v })} />
            </Field>
            <Field label="Start (blank = all day)">
              <TextInput type="time" value={i.start_time} onChange={(v) => setInput({ start_time: v, ...(v ? { end_date: undefined } : {}) })} />
            </Field>
            {i.start_time ? (
              <Field label="Minutes">
                <input
                  type="number"
                  min={5}
                  max={1440}
                  className={inputClass}
                  value={i.duration_minutes ?? 60}
                  onChange={(e) => setInput({ duration_minutes: e.target.value ? Number(e.target.value) : undefined })}
                />
              </Field>
            ) : (
              <Field label="Last day (multi-day)">
                <TextInput type="date" value={i.end_date} onChange={(v) => setInput({ end_date: v })} />
              </Field>
            )}
            <Field label="Repeat">
              <select
                className={inputClass}
                value={i.repeat ?? "none"}
                onChange={(e) =>
                  setInput({ repeat: e.target.value === "none" ? undefined : e.target.value, ...(e.target.value === "none" ? { repeat_until: undefined } : {}) })
                }
              >
                <option value="none">Doesn&apos;t repeat</option>
                <option value="daily">Daily</option>
                <option value="weekly">Weekly</option>
                <option value="monthly">Monthly</option>
              </select>
            </Field>
          </div>
          {i.repeat && i.repeat !== "none" && (
            <Field label="Repeat until (optional)">
              <TextInput type="date" value={i.repeat_until} onChange={(v) => setInput({ repeat_until: v })} />
            </Field>
          )}
          <Field label="Who it's for (none = whole household)">
            <MemberPicker members={members} names={i.participant_names} onChange={(n) => setInput({ participant_names: n })} />
          </Field>
          <Field label="Location">
            <TextInput value={i.location} maxLength={200} onChange={(v) => setInput({ location: v })} />
          </Field>
          <Field label="Notes">
            <TextInput value={i.notes} maxLength={500} onChange={(v) => setInput({ notes: v })} />
          </Field>
        </>
      );
    }
    case "add_todo": {
      const i = call.input;
      return (
        <>
          <Field label="To-do">
            <TextInput value={i.text} maxLength={200} onChange={(v) => setInput({ text: v })} />
          </Field>
          <Field label="For (none = both parents, shared)">
            <MemberPicker
              members={members.filter((m) => m.role === "ADULT")}
              names={i.member_names}
              onChange={(n) => setInput({ member_names: n })}
            />
          </Field>
          <div className="flex flex-wrap items-end gap-4">
            <Field label="Due">
              <TextInput type="date" value={i.due_date} onChange={(v) => setInput({ due_date: v })} />
            </Field>
            <label className="flex items-center gap-2 pb-2 text-sm text-gray-300">
              <input type="checkbox" checked={!!i.priority} onChange={(e) => setInput({ priority: e.target.checked || undefined })} />
              Important
            </label>
          </div>
        </>
      );
    }
    case "add_shopping_items": {
      const item = call.input.items[0] ?? { name: "" };
      return (
        <div className="grid grid-cols-2 gap-3">
          <Field label="Item">
            <TextInput value={item.name} maxLength={60} onChange={(v) => setInput({ items: [{ ...item, name: v ?? "" }] })} />
          </Field>
          <Field label="Column">
            <select
              className={inputClass}
              value={item.category ?? "GROCERIES"}
              onChange={(e) => setInput({ items: [{ ...item, category: e.target.value }] })}
            >
              <option value="GROCERIES">Groceries</option>
              <option value="OTHER">Other</option>
            </select>
          </Field>
        </div>
      );
    }
    case "save_packing_rule": {
      const i = call.input;
      const trigger = i.trigger;
      return (
        <>
          <Field label="Rule name">
            <TextInput value={i.name} maxLength={60} onChange={(v) => setInput({ name: v })} />
          </Field>
          <Field label="When">
            <select
              className={inputClass}
              value={trigger.type}
              onChange={(e) =>
                setInput({ trigger: e.target.value === "weekdays" ? { type: "weekdays", days: ["monday", "tuesday", "wednesday", "thursday", "friday"] } : { type: "event" } })
              }
            >
              <option value="event">On days with a matching calendar event</option>
              <option value="weekdays">On fixed weekdays</option>
            </select>
          </Field>
          {trigger.type === "event" ? (
            <Field label="Event title words (comma-separated; blank = rule name)">
              <TextInput
                value={(trigger.keywords ?? []).join(", ")}
                onChange={(v) => {
                  const keywords = (v ?? "").split(",").map((k) => k.trim()).filter(Boolean);
                  setInput({ trigger: { type: "event", ...(keywords.length ? { keywords } : {}) } });
                }}
              />
            </Field>
          ) : (
            <div className="flex flex-wrap gap-2">
              {WEEKDAYS.map((day) => {
                const on = trigger.days.includes(day);
                return (
                  <button
                    key={day}
                    type="button"
                    aria-pressed={on}
                    className={`rounded-full px-3 py-1 text-sm ${on ? "bg-sky-600 text-white" : "bg-gray-800 text-gray-400"}`}
                    onClick={() =>
                      setInput({ trigger: { type: "weekdays", days: on ? trigger.days.filter((d) => d !== day) : [...trigger.days, day] } })
                    }
                  >
                    {day.slice(0, 3)}
                  </button>
                );
              })}
            </div>
          )}
          <Field label={trigger.type === "event" ? "For (none = whoever the event is for)" : "For"}>
            <MemberPicker members={members} names={i.member_names} onChange={(n) => setInput({ member_names: n })} />
          </Field>
          <Field label="Bring">
            <ItemListEditor items={i.bring} onChange={(v) => setInput({ bring: v })} />
          </Field>
          <Field label="Wear">
            <ItemListEditor items={i.wear} onChange={(v) => setInput({ wear: v })} />
          </Field>
          <Field label="Do">
            <ItemListEditor items={i.do} onChange={(v) => setInput({ do: v })} />
          </Field>
        </>
      );
    }
    case "add_packing_extras": {
      const i = call.input;
      const byKind = (kind: "bring" | "wear" | "do") => i.items.filter((it) => it.kind === kind).map((it) => it.text);
      const setKind = (kind: "bring" | "wear" | "do", texts: string[] | undefined) =>
        setInput({ items: [...i.items.filter((it) => it.kind !== kind), ...(texts ?? []).map((text) => ({ text, kind }))] });
      return (
        <>
          <Field label="Date">
            <TextInput type="date" value={i.date} onChange={(v) => setInput({ date: v })} />
          </Field>
          <Field label="For">
            <MemberPicker members={members} names={i.member_names} onChange={(n) => setInput({ member_names: n })} />
          </Field>
          <Field label="Bring">
            <ItemListEditor items={byKind("bring")} onChange={(v) => setKind("bring", v)} />
          </Field>
          <Field label="Wear">
            <ItemListEditor items={byKind("wear")} onChange={(v) => setKind("wear", v)} />
          </Field>
          <Field label="Do">
            <ItemListEditor items={byKind("do")} onChange={(v) => setKind("do", v)} />
          </Field>
        </>
      );
    }
    case "remember": {
      const i = call.input;
      return (
        <>
          <Field label="Fact">
            <TextInput value={i.text} maxLength={200} onChange={(v) => setInput({ text: v })} />
          </Field>
          <Field label="Kind">
            <select className={inputClass} value={i.category} onChange={(e) => setInput({ category: e.target.value })}>
              <option value="person">Person</option>
              <option value="place">Place</option>
              <option value="pantry">Always in the cupboard</option>
              <option value="preference">Preference</option>
              <option value="general">Other</option>
            </select>
          </Field>
          <Field label="About (optional)">
            <MemberPicker
              single
              members={members}
              names={i.member_name ? [i.member_name] : undefined}
              onChange={(n) => setInput({ member_name: n?.[0] })}
            />
          </Field>
        </>
      );
    }
    case "add_gift_ideas": {
      const i = call.input;
      return (
        <>
          <Field label="Who it's for (a new name adds a new person)">
            <TextInput value={i.person_name} maxLength={60} onChange={(v) => setInput({ person_name: v })} />
          </Field>
          <Field label="Ideas">
            <ItemListEditor
              items={i.ideas.map((idea) => idea.text)}
              // Keep each kept idea's notes, link and price.
              onChange={(texts) => setInput({ ideas: (texts ?? []).map((text) => i.ideas.find((idea) => idea.text === text) ?? { text }) })}
            />
          </Field>
          <Field label="For">
            <select
              className={inputClass}
              value={i.occasion ?? "any"}
              onChange={(e) => setInput({ occasion: e.target.value === "any" ? undefined : e.target.value })}
            >
              <option value="any">Any time</option>
              <option value="christmas">Christmas</option>
              <option value="birthday">Birthday</option>
            </select>
          </Field>
          <label className="flex items-center gap-2 text-sm text-gray-300">
            <input type="checkbox" checked={!!i.private} onChange={(e) => setInput({ private: e.target.checked || undefined })} />
            Private: only I can see it
          </label>
        </>
      );
    }
    case "save_birthday":
      return (
        <div className="grid grid-cols-2 gap-3">
          <Field label="Whose birthday">
            <TextInput value={call.input.person_name} maxLength={60} onChange={(v) => setInput({ person_name: v })} />
          </Field>
          <Field label="Date of birth">
            <TextInput type="date" value={call.input.birth_date} onChange={(v) => setInput({ birth_date: v })} />
          </Field>
        </div>
      );
    case "cancel_event":
      return (
        <Field label="Cancel">
          <select className={inputClass} value={call.input.scope} onChange={(e) => setInput({ scope: e.target.value })}>
            <option value="this_occurrence">Just this occurrence</option>
            <option value="series">Every occurrence</option>
          </select>
        </Field>
      );
    case "move_event":
      return (
        <div className="grid grid-cols-2 gap-3">
          <Field label="New date">
            <TextInput type="date" value={call.input.new_date} onChange={(v) => setInput({ new_date: v })} />
          </Field>
          <Field label="New start time">
            <TextInput type="time" value={call.input.new_start_time} onChange={(v) => setInput({ new_start_time: v })} />
          </Field>
        </div>
      );
    default:
      return null;
  }
}
