"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { GiftIdeaDTO, GiftListsDTO, GiftPersonDTO } from "@/lib/gifts";
import { GIFT_OCCASION_LABEL, givenLabel, upcomingGifts } from "@/lib/giftRules";
import { subscribeToFamilyEvents } from "@/lib/realtime";
import { fetchJson } from "@/lib/fetchJson";
import GiftIdeaModal, { type GiftIdeaPayload } from "@/components/GiftIdeaModal";
import GiftPersonModal from "@/components/GiftPersonModal";
import { SPECIAL_OCCASIONS_QUERY_KEY } from "@/components/SpecialOccasionList";

type Status = GiftIdeaDTO["status"];
type Filter = "ALL" | "CHRISTMAS" | "BIRTHDAY";
type Request = { url: string; method: string; body?: unknown };

const FILTERS: { value: Filter; label: string }[] = [
  { value: "ALL", label: "All ideas" },
  { value: "CHRISTMAS", label: "🎄 Christmas" },
  { value: "BIRTHDAY", label: "🎂 Birthdays" },
];

export function countdown(days: number): string {
  if (days === 0) return "today";
  return days === 1 ? "tomorrow" : `in ${days} days`;
}

export default function GiftLists({ viewerId, initialLists }: { viewerId: string; initialLists?: GiftListsDTO }) {
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>("ALL");
  const [newName, setNewName] = useState("");
  const [ideaModal, setIdeaModal] = useState<{ person: GiftPersonDTO; idea?: GiftIdeaDTO } | null>(null);
  const [personModalId, setPersonModalId] = useState<number | null>(null);

  const { data } = useQuery({
    // Keyed by login: the query cache outlives a sign-out, and the next person to sign in on
    // this device must not see the last one's lists.
    queryKey: ["gifts", viewerId],
    queryFn: () => fetchJson<GiftListsDTO>("/api/gifts"),
    initialData: initialLists,
    refetchInterval: subscribeToFamilyEvents(),
  });

  const mutation = useMutation({
    mutationFn: ({ url, method, body }: Request) => fetchJson(url, { method, body }),
    onMutate: () => setError(null),
    onError: (e: Error) => setError(e.message),
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: SPECIAL_OCCASIONS_QUERY_KEY });
      return queryClient.invalidateQueries({ queryKey: ["gifts"] });
    },
  });

  /** Runs a change; returns an error message for the form to show, or null. */
  async function run(request: Request): Promise<string | null> {
    try {
      await mutation.mutateAsync(request);
      return null;
    } catch (e) {
      return e instanceof Error ? e.message : "Something went wrong";
    }
  }

  if (!data) return <p className="text-center text-gray-500">Loading…</p>;

  const family = data.people.filter((p) => p.familyMemberId !== null);
  const others = data.people.filter((p) => p.familyMemberId === null);
  const upcoming = upcomingGifts(data.people, data.christmas);
  const personForModal = data.people.find((p) => p.id === personModalId);

  async function addPerson(e: React.FormEvent) {
    e.preventDefault();
    if (!newName.trim()) return;
    if ((await run({ url: "/api/gifts/people", method: "POST", body: { name: newName } })) === null) setNewName("");
  }

  const card = (person: GiftPersonDTO) => (
    <PersonCard
      key={person.id}
      person={person}
      filter={filter}
      onAdd={() => setIdeaModal({ person })}
      onEdit={(idea) => setIdeaModal({ person, idea })}
      onStatus={(idea, status) => run({ url: `/api/gifts/ideas/${idea.id}`, method: "PATCH", body: { status } })}
      onSettings={() => setPersonModalId(person.id)}
    />
  );

  return (
    <div className="space-y-10">
      {error && !ideaModal && !personForModal && (
        <p role="alert" className="text-sm text-red-400">
          {error}
        </p>
      )}

      {upcoming.length > 0 && (
        <section>
          <h2 className="mb-3 text-xl text-white">Coming up</h2>
          <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {upcoming.map((u) => (
              <li key={`${u.person.id}-${u.occasion}`} className="rounded-xl bg-gray-900 px-4 py-3">
                <p className="text-white">
                  <span aria-hidden="true">{u.occasion === "CHRISTMAS" ? "🎄" : "🎂"}</span> {u.person.name}{" "}
                  <span className="text-gray-400">
                    · {GIFT_OCCASION_LABEL[u.occasion]} {countdown(u.daysUntil)}
                  </span>
                </p>
                <p className={`text-sm ${u.bought ? "text-emerald-400" : "text-amber-300"}`}>
                  {u.ideas === 1 ? "1 idea" : `${u.ideas} ideas`}, {u.bought ? `${u.bought} bought` : "nothing bought"}
                </p>
              </li>
            ))}
          </ul>
        </section>
      )}

      <div role="group" aria-label="Show ideas for" className="flex flex-wrap gap-2">
        {FILTERS.map((f) => (
          <button
            key={f.value}
            type="button"
            aria-pressed={filter === f.value}
            onClick={() => setFilter(f.value)}
            className={`rounded-full px-4 py-2 text-sm ${
              filter === f.value ? "bg-gray-600 text-white" : "bg-gray-800 text-gray-400 hover:text-white"
            }`}
          >
            {f.label}
          </button>
        ))}
      </div>

      <section>
        <h2 className="mb-3 text-xl text-white">Family</h2>
        <div className="grid items-start gap-4 md:grid-cols-2 lg:grid-cols-3">{family.map(card)}</div>
      </section>

      <section>
        <h2 className="mb-3 text-xl text-white">Other people</h2>
        <form onSubmit={addPerson} className="mb-4 flex max-w-md gap-2">
          <input
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            maxLength={60}
            aria-label="Name of someone to add"
            placeholder="Add someone, e.g. Grandad"
            className="min-w-0 flex-1 rounded-lg bg-gray-800 px-4 py-2 text-white placeholder-gray-500 focus:outline-none focus:ring-2 focus:ring-gray-500"
          />
          <button type="submit" disabled={mutation.isPending} className="rounded-lg bg-gray-700 px-4 py-2 text-white hover:bg-gray-600 disabled:opacity-50">
            Add
          </button>
        </form>
        {others.length > 0 ? (
          <div className="grid items-start gap-4 md:grid-cols-2 lg:grid-cols-3">{others.map(card)}</div>
        ) : (
          <p className="text-sm text-gray-500">Grandparents, teachers, friends: add anyone you buy for.</p>
        )}
      </section>

      {ideaModal && (
        <GiftIdeaModal
          person={ideaModal.person}
          idea={ideaModal.idea}
          onClose={() => setIdeaModal(null)}
          onSave={(payload: GiftIdeaPayload) =>
            run(
              ideaModal.idea
                ? { url: `/api/gifts/ideas/${ideaModal.idea.id}`, method: "PATCH", body: payload }
                : { url: "/api/gifts/ideas", method: "POST", body: { ...payload, personId: ideaModal.person.id } }
            )
          }
          onDelete={() => run({ url: `/api/gifts/ideas/${ideaModal.idea!.id}`, method: "DELETE" })}
        />
      )}
      {personForModal && (
        <GiftPersonModal
          person={personForModal}
          birthdays={data.birthdays}
          onClose={() => setPersonModalId(null)}
          run={run}
        />
      )}
    </div>
  );
}

function PersonCard({
  person,
  filter,
  onAdd,
  onEdit,
  onStatus,
  onSettings,
}: {
  person: GiftPersonDTO;
  filter: Filter;
  onAdd: () => void;
  onEdit: (idea: GiftIdeaDTO) => void;
  onStatus: (idea: GiftIdeaDTO, status: Status) => void;
  onSettings: () => void;
}) {
  // An any-time idea could be used for either, so it shows under both.
  const shown = person.ideas.filter((i) => filter === "ALL" || i.occasion === filter || i.occasion === "ANY");
  const open = shown.filter((i) => i.status !== "GIVEN");
  const given = shown.filter((i) => i.status === "GIVEN");
  return (
    <article aria-label={`Gifts for ${person.name}`} className="rounded-2xl bg-gray-900 p-5">
      <header className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="break-words text-lg font-medium text-white">
            {person.name}
            {person.isViewer && <span className="ml-2 text-sm font-normal text-gray-400">your wish list</span>}
          </h3>
          <button type="button" onClick={onSettings} className="text-left text-sm text-gray-400 hover:text-white">
            {person.birthday
              ? `🎂 ${countdown(person.birthday.daysUntil)}, turning ${person.birthday.turning}`
              : person.familyMemberId === null
                ? "Birthday & settings"
                : "Add birthday"}
          </button>
        </div>
        <button
          type="button"
          onClick={onAdd}
          aria-label={`Add an idea for ${person.name}`}
          className="shrink-0 rounded-lg bg-gray-700 px-3 py-2 text-sm text-white hover:bg-gray-600"
        >
          + Idea
        </button>
      </header>

      {open.length > 0 ? (
        <ul className="mt-4 space-y-3">
          {open.map((idea) => (
            <IdeaRow key={idea.id} idea={idea} onEdit={() => onEdit(idea)} onStatus={(s) => onStatus(idea, s)} />
          ))}
        </ul>
      ) : (
        <p className="mt-4 text-sm text-gray-500">No ideas yet.</p>
      )}

      {given.length > 0 && (
        <details className="mt-4 border-t border-gray-800 pt-3">
          <summary className="cursor-pointer text-sm text-gray-400">Already given ({given.length})</summary>
          <ul className="mt-3 space-y-3">
            {given.map((idea) => (
              <IdeaRow key={idea.id} idea={idea} onEdit={() => onEdit(idea)} onStatus={(s) => onStatus(idea, s)} />
            ))}
          </ul>
        </details>
      )}
    </article>
  );
}

function IdeaRow({ idea, onEdit, onStatus }: { idea: GiftIdeaDTO; onEdit: () => void; onStatus: (status: Status) => void }) {
  const details = [
    idea.status === "GIVEN" ? givenLabel(idea.occasion, idea.givenOn) : idea.occasion !== "ANY" ? GIFT_OCCASION_LABEL[idea.occasion] : null,
    idea.price,
    idea.isMine ? null : `from ${idea.addedBy}`,
  ].filter(Boolean);
  return (
    <li>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="break-words text-white">
            {idea.status === "BOUGHT" && <span aria-hidden="true">✓ </span>}
            {idea.link ? (
              <a href={idea.link} target="_blank" rel="noopener noreferrer" className="underline decoration-gray-600 underline-offset-4 hover:decoration-white">
                {idea.text}
              </a>
            ) : (
              idea.text
            )}
            {idea.isPrivate && <span className="ml-2 whitespace-nowrap rounded bg-gray-800 px-1.5 py-0.5 text-xs text-gray-300">🔒 Only you</span>}
          </p>
          {details.length > 0 && <p className="text-sm text-gray-400">{details.join(" · ")}</p>}
          {idea.notes && <p className="break-words text-sm text-gray-500">{idea.notes}</p>}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {idea.canSetStatus && (
            <select
              aria-label={`Status of ${idea.text}`}
              value={idea.status}
              onChange={(e) => onStatus(e.target.value as Status)}
              className={`rounded-md bg-gray-800 px-2 py-1 text-sm ${idea.status === "BOUGHT" ? "text-emerald-400" : "text-gray-300"}`}
            >
              <option value="IDEA">Idea</option>
              <option value="BOUGHT">Bought</option>
              <option value="GIVEN">Given</option>
            </select>
          )}
          {idea.canEdit && (
            <button type="button" onClick={onEdit} aria-label={`Edit ${idea.text}`} className="text-sm text-gray-400 hover:text-white">
              Edit
            </button>
          )}
        </div>
      </div>
    </li>
  );
}
