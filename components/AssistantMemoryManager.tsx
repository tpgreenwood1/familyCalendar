"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { MemoryCategory } from "@prisma/client";
import type { AssistantMemoryDTO } from "@/lib/assistantMemory";
import type { RosterMember } from "@/lib/rosterMember";
import { subscribeToFamilyEvents } from "@/lib/realtime";
import { fetchJson } from "@/lib/fetchJson";

export const ASSISTANT_MEMORIES_QUERY_KEY = ["assistant-memories"];
const QUERY_KEY = ASSISTANT_MEMORIES_QUERY_KEY;

/** Matches the prompt cap in lib/assistantMemory.ts (MEMORY_PROMPT_MAX_ENTRIES); the page
 * warns from 80% of it. Kept as a literal so this client file doesn't import the Prisma-backed lib. */
const PROMPT_MAX_ENTRIES = 100;
const MAX_TEXT = 200;

const CATEGORIES: { value: MemoryCategory; label: string; icon: string; hint: string; placeholder: string }[] = [
  { value: "PERSON", label: "People", icon: "🧒", hint: "Who's who: school, class, clubs.", placeholder: "e.g. Sam is in Year 3 at St Mary's" },
  { value: "PLACE", label: "Places", icon: "📍", hint: "Venues and where things happen.", placeholder: "e.g. Swimming is at Riverside Leisure Centre" },
  { value: "PANTRY", label: "Always in the cupboard", icon: "🧂", hint: "Left off shopping lists made from recipes.", placeholder: "e.g. Olive oil" },
  { value: "PREFERENCE", label: "Preferences", icon: "💜", hint: "How the family likes things done.", placeholder: "e.g. Mia is vegetarian" },
  { value: "GENERAL", label: "Other facts", icon: "📝", hint: "Anything else worth remembering.", placeholder: "e.g. Bin day is Thursday" },
];

type MemoryPayload = { text: string; category: MemoryCategory; familyMemberId: number | null };

function fetchMemories(): Promise<AssistantMemoryDTO[]> {
  return fetchJson<AssistantMemoryDTO[]>("/api/assistant/memories");
}

function formatDate(value: Date | string): string {
  return new Date(value).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
}

function sourceLabel(memory: AssistantMemoryDTO): string {
  return memory.source === "ASSISTANT" ? "via assistant" : "added by hand";
}

export default function AssistantMemoryManager({
  initialMemories,
  members,
}: {
  initialMemories: AssistantMemoryDTO[];
  members: RosterMember[];
}) {
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<number | null>(null);

  const { data: memories = [] } = useQuery({
    queryKey: QUERY_KEY,
    queryFn: fetchMemories,
    initialData: initialMemories,
    refetchInterval: subscribeToFamilyEvents(),
  });

  const memberName = (id: number | null) => (id == null ? null : members.find((m) => m.id === id)?.name ?? null);

  function onSettled() {
    queryClient.invalidateQueries({ queryKey: QUERY_KEY });
  }
  function onError(err: Error) {
    setError(err.message || "Something went wrong. Please try again.");
  }

  const createMemory = useMutation({
    mutationFn: (payload: MemoryPayload) => fetchJson("/api/assistant/memories", { method: "POST", body: payload }),
    onSuccess: () => setError(null),
    onError,
    onSettled,
  });

  const updateMemory = useMutation({
    mutationFn: ({ id, payload }: { id: number; payload: MemoryPayload }) =>
      fetchJson(`/api/assistant/memories/${id}`, { method: "PATCH", body: payload }),
    onSuccess: () => {
      setError(null);
      setEditingId(null);
    },
    onError,
    onSettled,
  });

  const deleteMemory = useMutation({
    mutationFn: (id: number) => fetchJson(`/api/assistant/memories/${id}`, { method: "DELETE" }),
    onMutate: async (id) => {
      const previous = queryClient.getQueryData<AssistantMemoryDTO[]>(QUERY_KEY) ?? [];
      queryClient.setQueryData<AssistantMemoryDTO[]>(QUERY_KEY, (prev = []) => prev.filter((m) => m.id !== id));
      return { previous };
    },
    onSuccess: () => setError(null),
    onError: (err, _id, context) => {
      if (context) queryClient.setQueryData(QUERY_KEY, context.previous);
      onError(err);
    },
    onSettled,
  });

  function handleDelete(memory: AssistantMemoryDTO) {
    if (!window.confirm(`Forget "${memory.text}"?`)) return;
    deleteMemory.mutate(memory.id);
  }

  const nearlyFull = memories.length >= PROMPT_MAX_ENTRIES * 0.8;

  return (
    <div className="mx-auto w-full max-w-3xl">
      <p className="mb-6 text-gray-400">
        Things the family has taught the assistant. It reads these every time it helps you, so keep them short and
        true. Nothing is saved here without a grown-up adding or approving it.
      </p>

      {nearlyFull && (
        <p role="status" className="mb-6 rounded-xl bg-amber-500/10 px-4 py-3 text-sm text-amber-200">
          Memory is nearly full ({memories.length} of {PROMPT_MAX_ENTRIES}). Past that, the assistant only reads people,
          places and the most recently changed facts.
        </p>
      )}

      <MemoryForm
        members={members}
        submitLabel="Remember"
        pending={createMemory.isPending}
        onSubmit={(payload) => createMemory.mutateAsync(payload).then(() => true, () => false)}
      />

      {error && <p className="mt-4 text-sm text-red-400">{error}</p>}

      {memories.length === 0 && (
        <p className="mt-8 text-sm text-gray-500">Nothing remembered yet — add a fact above.</p>
      )}

      {CATEGORIES.map((category) => {
        const inCategory = memories.filter((m) => m.category === category.value);
        if (inCategory.length === 0) return null;
        const isPantry = category.value === "PANTRY";
        return (
          <section key={category.value} className="mt-8 rounded-xl bg-gray-900 p-6" aria-label={category.label}>
            <h2 className="text-xl font-medium text-white">
              <span aria-hidden="true">{category.icon}</span> {category.label}
            </h2>
            <p className="mb-4 text-sm text-gray-500">{category.hint}</p>

            {isPantry && (
              <ul className="mb-2 flex flex-wrap gap-2">
                {inCategory
                  .filter((m) => m.id !== editingId)
                  .map((memory) => (
                    <li
                      key={memory.id}
                      title={`${sourceLabel(memory)} · ${formatDate(memory.createdAt)}`}
                      className="flex items-center gap-1 rounded-full bg-gray-800 py-1 pl-3 pr-1 text-white"
                    >
                      <button
                        type="button"
                        onClick={() => setEditingId(memory.id)}
                        aria-label={`Edit "${memory.text}"`}
                        className="hover:underline"
                      >
                        {memory.text}
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDelete(memory)}
                        aria-label={`Forget "${memory.text}"`}
                        className="rounded-full px-2 text-gray-400 hover:bg-gray-700 hover:text-white"
                      >
                        ×
                      </button>
                    </li>
                  ))}
              </ul>
            )}

            <ul>
              {inCategory
                .filter((m) => !isPantry || m.id === editingId)
                .map((memory) =>
                  memory.id === editingId ? (
                    <li key={memory.id} className="border-b border-gray-800 py-3">
                      <MemoryForm
                        members={members}
                        initial={memory}
                        submitLabel="Save"
                        pending={updateMemory.isPending}
                        onCancel={() => setEditingId(null)}
                        onSubmit={(payload) =>
                          updateMemory.mutateAsync({ id: memory.id, payload }).then(() => true, () => false)
                        }
                      />
                    </li>
                  ) : (
                    <li key={memory.id} className="flex items-start gap-3 border-b border-gray-800 py-3">
                      <span className="min-w-0 flex-1">
                        <span className="block text-lg text-white">{memory.text}</span>
                        <span className="block text-xs text-gray-500">
                          {memberName(memory.familyMemberId) && <>About {memberName(memory.familyMemberId)} · </>}
                          {sourceLabel(memory)} · {formatDate(memory.createdAt)}
                        </span>
                      </span>
                      <button
                        type="button"
                        onClick={() => setEditingId(memory.id)}
                        aria-label={`Edit "${memory.text}"`}
                        className="shrink-0 rounded-lg px-3 py-2 text-sm text-gray-400 hover:bg-gray-800 hover:text-white"
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDelete(memory)}
                        aria-label={`Forget "${memory.text}"`}
                        className="shrink-0 rounded-lg px-3 py-2 text-sm text-gray-400 hover:bg-gray-800 hover:text-white"
                      >
                        Forget
                      </button>
                    </li>
                  )
                )}
            </ul>
          </section>
        );
      })}
    </div>
  );
}

function MemoryForm({
  members,
  initial,
  submitLabel,
  pending,
  onSubmit,
  onCancel,
}: {
  members: RosterMember[];
  initial?: AssistantMemoryDTO;
  submitLabel: string;
  pending: boolean;
  onSubmit: (payload: MemoryPayload) => Promise<boolean>;
  onCancel?: () => void;
}) {
  const [text, setText] = useState(initial?.text ?? "");
  const [category, setCategory] = useState<MemoryCategory>(initial?.category ?? "PERSON");
  const [familyMemberId, setFamilyMemberId] = useState<number | null>(initial?.familyMemberId ?? null);
  const idPrefix = initial ? `memory-${initial.id}` : "memory-new";
  const placeholder = CATEGORIES.find((c) => c.value === category)?.placeholder;

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = text.trim();
    if (!trimmed) return;
    const ok = await onSubmit({ text: trimmed, category, familyMemberId });
    if (ok && !initial) setText("");
  }

  return (
    <form
      onSubmit={handleSubmit}
      onKeyDown={(e) => {
        if (e.key === "Escape") onCancel?.();
      }}
      className={`flex flex-col gap-3 ${initial ? "" : "rounded-xl bg-gray-900 p-6"}`}
    >
      {!initial && <h2 className="text-lg font-medium text-white">Teach the assistant something</h2>}
      <label htmlFor={`${idPrefix}-text`} className="sr-only">
        Fact
      </label>
      <input
        id={`${idPrefix}-text`}
        type="text"
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder={placeholder}
        maxLength={MAX_TEXT}
        autoFocus={!!initial}
        className="rounded-lg bg-gray-800 px-4 py-3 text-lg text-white placeholder-gray-500 focus:outline-none focus:ring-2 focus:ring-gray-500"
      />
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-2 text-sm text-gray-400">
          Kind
          <select
            value={category}
            onChange={(e) => setCategory(e.target.value as MemoryCategory)}
            className="rounded-lg bg-gray-800 px-3 py-2 text-white focus:outline-none focus:ring-2 focus:ring-gray-500"
          >
            {CATEGORIES.map((c) => (
              <option key={c.value} value={c.value}>
                {c.icon} {c.label}
              </option>
            ))}
          </select>
        </label>
        <label className="flex items-center gap-2 text-sm text-gray-400">
          About
          <select
            value={familyMemberId ?? ""}
            onChange={(e) => setFamilyMemberId(e.target.value ? Number(e.target.value) : null)}
            className="rounded-lg bg-gray-800 px-3 py-2 text-white focus:outline-none focus:ring-2 focus:ring-gray-500"
          >
            <option value="">Nobody in particular</option>
            {members.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
              </option>
            ))}
          </select>
        </label>
        <span className="ml-auto text-xs text-gray-500">
          {text.length}/{MAX_TEXT}
        </span>
      </div>
      <div className="flex gap-2">
        <button
          type="submit"
          disabled={pending || !text.trim()}
          className="rounded-lg bg-gray-700 px-5 py-2 text-lg text-white hover:bg-gray-600 disabled:opacity-50"
        >
          {submitLabel}
        </button>
        {onCancel && (
          <button
            type="button"
            onClick={onCancel}
            className="rounded-lg px-5 py-2 text-lg text-gray-400 hover:bg-gray-800 hover:text-white"
          >
            Cancel
          </button>
        )}
      </div>
    </form>
  );
}
