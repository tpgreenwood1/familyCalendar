"use client";

import { useState } from "react";
import type { GiftIdeaDTO, GiftPersonDTO } from "@/lib/gifts";
import { GIFT_OCCASION_LABEL } from "@/lib/giftRules";

type Occasion = GiftIdeaDTO["occasion"];
export type GiftIdeaPayload = {
  text: string;
  notes: string | null;
  link: string | null;
  price: string | null;
  occasion: Occasion;
  isPrivate?: boolean;
};

const inputClass =
  "w-full rounded-lg bg-gray-800 px-4 py-3 text-white placeholder-gray-500 focus:outline-none focus:ring-2 focus:ring-gray-500";

export default function GiftIdeaModal({
  person,
  idea,
  onClose,
  onSave,
  onDelete,
}: {
  person: GiftPersonDTO;
  idea?: GiftIdeaDTO;
  onClose: () => void;
  /** Both resolve to an error message, or null when it worked. */
  onSave: (payload: GiftIdeaPayload) => Promise<string | null>;
  onDelete: () => Promise<string | null>;
}) {
  const [text, setText] = useState(idea?.text ?? "");
  const [notes, setNotes] = useState(idea?.notes ?? "");
  const [link, setLink] = useState(idea?.link ?? "");
  const [price, setPrice] = useState(idea?.price ?? "");
  const [occasion, setOccasion] = useState<Occasion>(idea?.occasion ?? "ANY");
  const [isPrivate, setIsPrivate] = useState(idea?.isPrivate ?? false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const mine = !idea || idea.isMine;

  async function submit(action: () => Promise<string | null>) {
    setSaving(true);
    const problem = await action();
    setSaving(false);
    if (problem) setError(problem);
    else onClose();
  }

  const whoSees = isPrivate
    ? "Only your login can see this."
    : person.isViewer
      ? "It's your own list, so the other grown-ups can see this."
      : person.hasLogin
        ? `The rest of the family can see this, but not ${person.name}.`
        : "Every grown-up in the family can see this.";

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 px-4" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="gift-idea-title"
        className="max-h-[85vh] w-full max-w-lg overflow-y-auto rounded-2xl bg-gray-900 p-6"
        onClick={(e) => e.stopPropagation()}
      >
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (!text.trim()) return setError("What's the idea?");
            void submit(() =>
              onSave({ text, notes: notes || null, link: link || null, price: price || null, occasion, ...(mine ? { isPrivate } : {}) })
            );
          }}
        >
          <h2 id="gift-idea-title" className="text-2xl font-medium text-white">
            {idea ? "Edit idea" : "New idea"} for {person.name}
          </h2>
          <input value={text} onChange={(e) => setText(e.target.value)} maxLength={200} autoFocus aria-label="Gift idea" placeholder="e.g. Bike gloves" className={`${inputClass} text-lg`} />
          <div role="group" aria-label="What it's for" className="flex flex-wrap gap-2">
            {(["ANY", "CHRISTMAS", "BIRTHDAY"] as const).map((o) => (
              <button
                key={o}
                type="button"
                aria-pressed={occasion === o}
                onClick={() => setOccasion(o)}
                className={`rounded-lg px-4 py-2 text-sm ${occasion === o ? "bg-gray-600 text-white" : "bg-gray-800 text-gray-400 hover:text-white"}`}
              >
                {GIFT_OCCASION_LABEL[o]}
              </button>
            ))}
          </div>
          <input value={price} onChange={(e) => setPrice(e.target.value)} maxLength={30} aria-label="Price" placeholder="Price (optional), e.g. £25" className={inputClass} />
          <input value={link} onChange={(e) => setLink(e.target.value)} maxLength={500} type="url" aria-label="Link" placeholder="Link (optional), https://…" className={inputClass} />
          <textarea value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={500} rows={2} aria-label="Notes" placeholder="Notes (optional): size, colour, shop" className={inputClass} />
          <div>
            {mine && (
              <label className="flex items-center gap-2 text-white">
                <input type="checkbox" checked={isPrivate} onChange={(e) => setIsPrivate(e.target.checked)} className="h-5 w-5 accent-gray-500" />
                🔒 Private: only I can see it
              </label>
            )}
            <p className="mt-1 text-sm text-gray-400">{whoSees}</p>
          </div>
          {error && (
            <p role="alert" className="text-sm text-red-400">
              {error}
            </p>
          )}
          <div className="mt-2 flex gap-3">
            <button type="submit" disabled={saving} className="rounded-lg bg-gray-700 px-6 py-3 text-white hover:bg-gray-600 disabled:opacity-50">
              Save
            </button>
            {idea && (
              <button
                type="button"
                disabled={saving}
                onClick={() => window.confirm(`Remove "${idea.text}"?`) && void submit(onDelete)}
                className="rounded-lg px-4 py-3 text-gray-400 hover:bg-gray-800 hover:text-white disabled:opacity-50"
              >
                Remove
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
