"use client";

import { useState } from "react";
import type { GiftListsDTO, GiftPersonDTO } from "@/lib/gifts";

const inputClass = "w-full rounded-lg bg-gray-800 px-4 py-3 text-white focus:outline-none focus:ring-2 focus:ring-gray-500";
const NEW = "new";

/** Birthday link for anyone, plus rename/remove for people outside the family. */
export default function GiftPersonModal({
  person,
  birthdays,
  onClose,
  run,
}: {
  person: GiftPersonDTO;
  birthdays: GiftListsDTO["birthdays"];
  onClose: () => void;
  /** Resolves to an error message, or null when it worked. */
  run: (request: { url: string; method: string; body?: unknown }) => Promise<string | null>;
}) {
  const external = person.familyMemberId === null;
  const url = `/api/gifts/people/${person.id}`;
  const current = person.birthday ? String(person.birthday.occasionId) : "";
  const [name, setName] = useState(person.name);
  const [choice, setChoice] = useState(current || NEW);
  const [date, setDate] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  async function save(): Promise<string | null> {
    if (choice === NEW && date) {
      const title = `${external ? name.trim() : person.name}'s Birthday`;
      const problem = await run({ url: "/api/special-occasions", method: "POST", body: { title, type: "BIRTHDAY", originalDate: date } });
      if (problem) return problem;
    }
    const patch: Record<string, unknown> = {};
    if (external && name.trim() !== person.name) {
      patch.name = name;
      // A birthday found by name would be lost by renaming, so keep it linked.
      if (choice !== NEW) patch.birthdayOccasionId = Number(choice);
    }
    if (choice !== current && choice !== NEW) patch.birthdayOccasionId = Number(choice);
    // A new birthday is found by its title; an old link would win over it.
    if (choice === NEW && date && person.birthdayOccasionId !== null) patch.birthdayOccasionId = null;
    return Object.keys(patch).length ? run({ url, method: "PATCH", body: patch }) : null;
  }

  async function submit(action: () => Promise<string | null>) {
    setSaving(true);
    const problem = await action();
    setSaving(false);
    if (problem) setError(problem);
    else onClose();
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 px-4" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="gift-person-title"
        className="max-h-[85vh] w-full max-w-lg overflow-y-auto rounded-2xl bg-gray-900 p-6"
        onClick={(e) => e.stopPropagation()}
      >
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            void submit(save);
          }}
        >
          <h2 id="gift-person-title" className="text-2xl font-medium text-white">
            {person.name}
          </h2>
          {external && (
            <label className="text-sm text-gray-400">
              Name
              <input value={name} onChange={(e) => setName(e.target.value)} maxLength={60} className={`${inputClass} mt-1`} />
            </label>
          )}
          <label className="text-sm text-gray-400">
            Birthday
            <select value={choice} onChange={(e) => setChoice(e.target.value)} className={`${inputClass} mt-1`}>
              {!current && <option value={NEW}>Add a new date…</option>}
              {birthdays.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.title}
                </option>
              ))}
            </select>
          </label>
          {choice === NEW ? (
            <label className="text-sm text-gray-400">
              Date of birth (with the birth year)
              <input type="date" value={date} onChange={(e) => setDate(e.target.value)} className={`${inputClass} mt-1`} />
            </label>
          ) : (
            <p className="text-sm text-gray-500">Change the date itself on the Special Occasions page.</p>
          )}
          {error && (
            <p role="alert" className="text-sm text-red-400">
              {error}
            </p>
          )}
          <div className="mt-2 flex gap-3">
            <button type="submit" disabled={saving} className="rounded-lg bg-gray-700 px-6 py-3 text-white hover:bg-gray-600 disabled:opacity-50">
              Save
            </button>
            {external && (
              <button
                type="button"
                disabled={saving}
                onClick={() =>
                  window.confirm(`Remove ${person.name} and all their gift ideas?`) && void submit(() => run({ url, method: "DELETE" }))
                }
                className="rounded-lg px-4 py-3 text-gray-400 hover:bg-gray-800 hover:text-white disabled:opacity-50"
              >
                Remove person
              </button>
            )}
            <button type="button" onClick={onClose} className="ml-auto rounded-lg px-4 py-3 text-gray-400 hover:bg-gray-800 hover:text-white">
              Cancel
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
