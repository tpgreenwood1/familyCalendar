"use client";

import { useState } from "react";
import Link from "next/link";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { MemberPackingList, PackingKind, PackingLine, PackingList, PackingRuleDTO } from "@/lib/packing";
import type { RosterMember } from "@/lib/rosterMember";
import { subscribeToFamilyEvents } from "@/lib/realtime";
import { fetchJson } from "@/lib/fetchJson";
import { getFamilyMemberColor } from "@/lib/familyMemberColors";
import { getFamilyMemberAvatar } from "@/lib/familyMemberAvatars";
import PackingRuleModal, {
  KIND_SECTIONS,
  type PackingRulePayload,
  type PackingRulePrefill,
} from "@/components/PackingRuleModal";
import MemberChips from "@/components/MemberChips";

export const PACKING_RULES_QUERY_KEY = ["packing-rules"];
const packingKey = (date: string) => ["packing", date];

function fetchPackingList(date: string): Promise<PackingList> {
  return fetchJson<PackingList>(`/api/packing?date=${date}`);
}

function fetchPackingRules(): Promise<PackingRuleDTO[]> {
  return fetchJson<PackingRuleDTO[]>("/api/packing/rules");
}

async function fetchPreview(date: string): Promise<{ evening: string; morning: string }> {
  const [evening, morning] = await Promise.all(
    (["evening", "morning"] as const).map((mode) =>
      fetchJson<{ text: string }>(`/api/packing/preview?date=${date}&mode=${mode}`)
    )
  );
  return { evening: evening.text, morning: morning.text };
}

const DAY_LABELS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

// Plain YYYY-MM-DD calendar arithmetic in UTC, so the browser's own timezone never shifts the
// family-local date (and luxon stays out of the client bundle).
function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function formatDay(date: string): string {
  return new Date(`${date}T00:00:00Z`).toLocaleDateString("en-GB", {
    weekday: "long",
    day: "numeric",
    month: "long",
    timeZone: "UTC",
  });
}
const SECTION_KEY: Record<PackingKind, "bring" | "wear" | "do"> = { BRING: "bring", WEAR: "wear", DO: "do" };

function isSuggestion(line: PackingLine): boolean {
  return line.sources.every((s) => s.type === "suggestion");
}

function extraIds(line: PackingLine): number[] {
  return line.sources.flatMap((s) => (s.type === "extra" ? [s.extraId] : []));
}

/** "Swimming · one-off" -- where a line came from. */
function sourceLabel(line: PackingLine): string {
  const labels: string[] = [];
  for (const source of line.sources) {
    const label = source.type === "rule" ? source.ruleName : source.type === "extra" ? "one-off" : "suggested";
    if (!labels.includes(label)) labels.push(label);
  }
  return labels.join(" · ");
}

/**
 * Rule-editor starting values for an event with no packing rule (docs/ASSISTANT_WEB.md §6.3):
 * its title as name and keyword, the children it's for as members, and its cached
 * kitSuggestion lines as BRING items.
 */
function prefillForEvent(list: PackingList, eventId: number, title: string): PackingRulePrefill {
  const forEvent = (line: PackingLine) => line.sources.some((s) => s.type === "suggestion" && s.eventId === eventId);
  const memberIds = list.members
    .filter((m) => m.eventsWithoutRules.some((e) => e.eventId === eventId) || m.bring.some(forEvent))
    .map((m) => m.memberId);
  const texts: string[] = [];
  for (const member of list.members) {
    for (const line of member.bring.filter(forEvent)) {
      if (!texts.some((t) => t.toLowerCase() === line.text.toLowerCase())) texts.push(line.text);
    }
  }
  return { name: title, memberIds, items: texts.map((text) => ({ text, kind: "BRING" as const })) };
}

function describeTrigger(rule: PackingRuleDTO): string {
  if (rule.trigger === "WEEKDAYS") {
    const days = rule.daysOfWeek.map((d) => DAY_LABELS[d]).join(", ");
    return `Every ${days}${rule.activeDuringHoliday ? " (also in holidays)" : ""}`;
  }
  return `Events matching “${rule.matchKeywords.join("”, “")}”`;
}

type Tab = "lists" | "rules";

export default function PackingBoard({
  today,
  members,
  initialList,
  initialRules,
  initialTab = "lists",
}: {
  /** YYYY-MM-DD in the family's timezone. */
  today: string;
  members: RosterMember[];
  initialList: PackingList | null;
  initialRules: PackingRuleDTO[];
  initialTab?: Tab;
}) {
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<Tab>(initialTab);
  const [date, setDate] = useState(today);
  const [error, setError] = useState<string | null>(null);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [modal, setModal] = useState<{ rule?: PackingRuleDTO; prefill?: PackingRulePrefill } | null>(null);

  const tomorrow = addDays(today, 1);
  const membersById = new Map(members.map((m) => [m.id, m]));

  const listQuery = useQuery({
    queryKey: packingKey(date),
    queryFn: () => fetchPackingList(date),
    initialData: date === today && initialList ? initialList : undefined,
    refetchInterval: subscribeToFamilyEvents(),
  });

  const { data: rules = [] } = useQuery({
    queryKey: PACKING_RULES_QUERY_KEY,
    queryFn: fetchPackingRules,
    initialData: initialRules,
    refetchInterval: subscribeToFamilyEvents(),
  });

  // Under ["packing", date] so any packing change invalidates the preview too.
  const previewQuery = useQuery({
    queryKey: [...packingKey(date), "preview"],
    queryFn: () => fetchPreview(date),
    enabled: previewOpen,
  });

  function invalidatePacking() {
    queryClient.invalidateQueries({ queryKey: ["packing"] });
  }

  const saveRule = useMutation({
    mutationFn: ({ payload, ruleId }: { payload: PackingRulePayload; ruleId?: number }) =>
      ruleId
        ? fetchJson(`/api/packing/rules/${ruleId}`, { method: "PATCH", body: payload })
        : fetchJson("/api/packing/rules", { method: "POST", body: payload }),
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: PACKING_RULES_QUERY_KEY });
      invalidatePacking();
    },
  });

  const deleteRule = useMutation({
    mutationFn: (ruleId: number) => fetchJson(`/api/packing/rules/${ruleId}`, { method: "DELETE" }),
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: PACKING_RULES_QUERY_KEY });
      invalidatePacking();
    },
  });

  const addExtras = useMutation({
    mutationFn: (body: { date: string; familyMemberIds: number[]; items: { text: string; kind: PackingKind }[] }) =>
      fetchJson("/api/packing/extras", { method: "POST", body }),
    onSuccess: () => setError(null),
    onError: (err) => setError(err instanceof Error ? err.message : "Could not add item."),
    onSettled: invalidatePacking,
  });

  const removeExtras = useMutation({
    mutationFn: (ids: number[]) =>
      Promise.all(ids.map((id) => fetchJson(`/api/packing/extras/${id}`, { method: "DELETE" }))),
    onSuccess: () => setError(null),
    onError: () => setError("Could not remove item. Please try again."),
    onSettled: invalidatePacking,
  });

  async function handleSaveRule(payload: PackingRulePayload, ruleId?: number): Promise<string | null> {
    try {
      await saveRule.mutateAsync({ payload, ruleId });
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : "Could not save rule.";
    }
  }

  async function handleDeleteRule(ruleId: number): Promise<string | null> {
    try {
      await deleteRule.mutateAsync(ruleId);
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : "Could not delete rule.";
    }
  }

  function switchTab(next: Tab) {
    setTab(next);
    // Keep /packing/rules bookmarkable without a server round trip.
    window.history.replaceState(null, "", next === "rules" ? "/packing/rules" : "/packing");
  }

  const list = listQuery.data;
  const dateLabel = formatDay(date);

  return (
    <div className="mx-auto w-full max-w-5xl">
      <div className="mb-6 flex flex-wrap items-center justify-between gap-4">
        <div role="tablist" aria-label="Packing" className="flex gap-2">
          {(
            [
              { value: "lists", label: "🎒 Packing lists" },
              { value: "rules", label: "📏 Rules" },
            ] as const
          ).map((t) => (
            <button
              key={t.value}
              type="button"
              role="tab"
              aria-selected={tab === t.value}
              onClick={() => switchTab(t.value)}
              className={`rounded-lg px-4 py-2 text-lg ${
                tab === t.value ? "bg-gray-700 text-white" : "text-gray-400 hover:bg-gray-800 hover:text-white"
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>
        <Link href="/assistant/memory" className="text-sm text-gray-400 hover:text-white">
          🧠 Assistant memory →
        </Link>
      </div>

      {tab === "lists" ? (
        <div>
          <div className="mb-6 flex flex-wrap items-center gap-2">
            {[
              { value: today, label: "Today" },
              { value: tomorrow, label: "Tomorrow" },
            ].map((d) => (
              <button
                key={d.label}
                type="button"
                aria-pressed={date === d.value}
                onClick={() => setDate(d.value)}
                className={`rounded-lg px-4 py-2 ${
                  date === d.value ? "bg-gray-600 text-white" : "bg-gray-800 text-gray-400 hover:text-white"
                }`}
              >
                {d.label}
              </button>
            ))}
            <label className="flex items-center gap-2 text-sm text-gray-400">
              <span className="sr-only">Pick a date</span>
              <input
                type="date"
                value={date}
                onChange={(e) => e.target.value && setDate(e.target.value)}
                className="rounded-lg bg-gray-800 px-3 py-2 text-white [color-scheme:dark] focus:outline-none focus:ring-2 focus:ring-gray-500"
              />
            </label>
            <h2 className="ml-auto text-2xl font-medium text-white">{dateLabel}</h2>
          </div>

          {listQuery.isError && <p className="mb-4 text-sm text-gray-500">Could not load the packing list.</p>}
          {!list && listQuery.isLoading && <p className="text-sm text-gray-500">Loading…</p>}

          {list && list.unassignedEvents.length > 0 && (
            <ul className="mb-6 flex flex-col gap-2">
              {list.unassignedEvents.map((event) => {
                const rule = rules.find((r) => event.ruleIds.includes(r.id));
                return (
                  <li
                    key={event.eventId}
                    className="flex flex-wrap items-center gap-3 rounded-xl bg-amber-500/10 px-4 py-3 text-sm text-amber-200"
                  >
                    <span className="flex-1">
                      <strong>{event.title}</strong> has a packing rule but nobody is on the event. Add people to the
                      event on the <Link href="/calendar" className="underline">calendar</Link>, or choose who the
                      rule is for.
                    </span>
                    {rule && (
                      <button
                        type="button"
                        onClick={() => setModal({ rule })}
                        className="rounded-lg bg-gray-800 px-3 py-1 text-white hover:bg-gray-700"
                      >
                        Edit rule
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
          )}

          {list && list.members.length === 0 && (
            <div className="rounded-xl bg-gray-900 p-6 text-gray-400">
              <p className="text-lg">Nothing to pack for {dateLabel}. 🎉</p>
              <p className="mt-2 text-sm text-gray-500">
                Packing lists come from rules (e.g. “Swimming: towel, goggles”) and one-off items added below.
              </p>
            </div>
          )}

          {list && list.members.length > 0 && (
            <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
              {list.members.map((memberList) => (
                <MemberPackingCard
                  key={memberList.memberId}
                  memberList={memberList}
                  member={membersById.get(memberList.memberId)}
                  onRemoveExtras={(ids) => removeExtras.mutate(ids)}
                  onAddRuleForEvent={(eventId, title) => setModal({ prefill: prefillForEvent(list, eventId, title) })}
                />
              ))}
            </div>
          )}

          <AddExtraForm
            members={members}
            dateLabel={dateLabel}
            pending={addExtras.isPending}
            onAdd={(familyMemberIds, text, kind) =>
              addExtras.mutateAsync({ date, familyMemberIds, items: [{ text, kind }] }).then(
                () => true,
                () => false
              )
            }
          />

          <div className="mt-8 rounded-xl bg-gray-900 p-6">
            <button
              type="button"
              aria-expanded={previewOpen}
              onClick={() => setPreviewOpen((v) => !v)}
              className="text-lg text-white hover:text-gray-300"
            >
              {previewOpen ? "▾" : "▸"} Preview messages
            </button>
            {previewOpen && (
              <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-2">
                {previewQuery.isError && <p className="text-sm text-gray-500">Could not load the preview.</p>}
                {previewQuery.isLoading && <p className="text-sm text-gray-500">Loading…</p>}
                {previewQuery.data &&
                  (
                    [
                      { key: "evening", label: "🌙 Evening before" },
                      { key: "morning", label: "☀️ Morning of" },
                    ] as const
                  ).map((p) => (
                    <div key={p.key}>
                      <h3 className="mb-2 text-sm text-gray-400">{p.label}</h3>
                      <pre className="whitespace-pre-wrap rounded-lg bg-gray-950 p-4 font-mono text-sm text-gray-200">
                        {previewQuery.data[p.key]}
                      </pre>
                    </div>
                  ))}
                <p className="text-xs text-gray-500 md:col-span-2">
                  What the Telegram messages will say once scheduled packing reminders are switched on. Nothing is
                  sent from here.
                </p>
              </div>
            )}
          </div>
        </div>
      ) : (
        <div>
          <div className="mb-4 flex items-center justify-between">
            <p className="text-sm text-gray-400">
              Rules the packing lists are built from. The assistant can add these too.
            </p>
            <button
              type="button"
              onClick={() => setModal({})}
              className="rounded-lg bg-gray-700 px-5 py-3 text-lg text-white hover:bg-gray-600"
            >
              + Add rule
            </button>
          </div>

          {rules.length === 0 && (
            <p className="text-sm text-gray-500">
              No packing rules yet — add one like “Swimming: towel, goggles, spare clothes”.
            </p>
          )}

          <ul>
            {rules.map((rule) => {
              const who = rule.memberIds.map((id) => membersById.get(id)?.name).filter(Boolean);
              return (
                <li key={rule.id} className="border-b border-gray-800 py-4">
                  <button
                    type="button"
                    onClick={() => setModal({ rule })}
                    className="flex w-full items-start gap-4 text-left"
                  >
                    <span className="text-3xl" aria-hidden="true">
                      {rule.trigger === "EVENT" ? "📅" : "🗓️"}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-2">
                        <span className="truncate text-lg text-white">{rule.name}</span>
                        {!rule.active && (
                          <span className="rounded-full bg-gray-800 px-2 py-0.5 text-xs text-gray-400">off</span>
                        )}
                        {rule.source === "ASSISTANT" && (
                          <span className="rounded-full bg-gray-800 px-2 py-0.5 text-xs text-gray-400">
                            from assistant
                          </span>
                        )}
                      </span>
                      <span className="block text-sm text-gray-500">
                        {describeTrigger(rule)} · {who.length ? `for ${who.join(", ")}` : "for whoever is on the event"}
                      </span>
                      <span className="mt-1 block text-sm text-gray-400">
                        {KIND_SECTIONS.map((s) => {
                          const texts = rule.items.filter((i) => i.kind === s.kind).map((i) => i.text);
                          return texts.length ? `${s.icon} ${texts.join(", ")}` : null;
                        })
                          .filter(Boolean)
                          .join("   ")}
                      </span>
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {error && <p className="mt-4 text-sm text-gray-500">{error}</p>}

      {modal && (
        <PackingRuleModal
          rule={modal.rule}
          prefill={modal.prefill}
          members={members}
          onClose={() => setModal(null)}
          onSave={handleSaveRule}
          onDelete={handleDeleteRule}
        />
      )}
    </div>
  );
}

function MemberPackingCard({
  memberList,
  member,
  onRemoveExtras,
  onAddRuleForEvent,
}: {
  memberList: MemberPackingList;
  member: RosterMember | undefined;
  onRemoveExtras: (ids: number[]) => void;
  onAddRuleForEvent: (eventId: number, title: string) => void;
}) {
  const color = getFamilyMemberColor(member?.color ?? "");
  const avatar = member ? getFamilyMemberAvatar(member.avatar) : null;
  const suggestionEvent = (line: PackingLine) =>
    line.sources.find((s) => s.type === "suggestion") as
      | { type: "suggestion"; eventId: number; eventTitle: string }
      | undefined;

  return (
    <section className={`rounded-xl border-t-4 bg-gray-900 p-6 ${color.accent}`} aria-label={memberList.name}>
      <h3 className="flex items-center gap-2 text-2xl font-medium text-white">
        {avatar && <span aria-hidden="true">{avatar.emoji}</span>}
        {memberList.name}
      </h3>
      {memberList.reasons.length > 0 && (
        <p className="mt-1 text-sm text-gray-400">Because: {memberList.reasons.join(", ")}</p>
      )}

      {KIND_SECTIONS.map((section) => {
        const lines = memberList[SECTION_KEY[section.kind]];
        if (lines.length === 0) return null;
        return (
          <div key={section.kind} className="mt-4">
            <h4 className="mb-1 text-sm font-medium uppercase tracking-wide text-gray-400">
              {section.icon} {section.label}
            </h4>
            <ul>
              {lines.map((line) => {
                const suggested = isSuggestion(line);
                const extras = extraIds(line);
                const event = suggested ? suggestionEvent(line) : undefined;
                return (
                  <li
                    key={`${line.kind}:${line.text}`}
                    className="flex items-center gap-3 border-b border-gray-800 py-2"
                  >
                    <span className={`min-w-0 flex-1 ${suggested ? "italic text-gray-500" : "text-lg text-white"}`}>
                      {line.text}
                      <span className="ml-2 text-xs not-italic text-gray-500">{sourceLabel(line)}</span>
                    </span>
                    {event && (
                      <button
                        type="button"
                        onClick={() => onAddRuleForEvent(event.eventId, event.eventTitle)}
                        className="shrink-0 rounded-lg px-2 py-1 text-sm text-gray-400 hover:bg-gray-800 hover:text-white"
                      >
                        Save as rule
                      </button>
                    )}
                    {extras.length > 0 && (
                      <button
                        type="button"
                        onClick={() => onRemoveExtras(extras)}
                        aria-label={`Remove one-off "${line.text}"`}
                        className="shrink-0 rounded-lg px-3 py-1 text-sm text-gray-400 hover:bg-gray-800 hover:text-white"
                      >
                        Remove
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
        );
      })}

      {memberList.eventsWithoutRules.length > 0 && (
        <ul className="mt-4 flex flex-col gap-2">
          {memberList.eventsWithoutRules.map((event) => (
            <li
              key={event.eventId}
              className="flex items-center gap-3 rounded-lg bg-gray-800/60 px-3 py-2 text-sm text-gray-300"
            >
              <span className="flex-1">
                📅 <strong>{event.title}</strong>: no packing list yet
              </span>
              <button
                type="button"
                onClick={() => onAddRuleForEvent(event.eventId, event.title)}
                className="shrink-0 rounded-lg bg-gray-700 px-3 py-1 text-white hover:bg-gray-600"
              >
                Add one
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function AddExtraForm({
  members,
  dateLabel,
  pending,
  onAdd,
}: {
  members: RosterMember[];
  dateLabel: string;
  pending: boolean;
  onAdd: (familyMemberIds: number[], text: string, kind: PackingKind) => Promise<boolean>;
}) {
  const [memberIds, setMemberIds] = useState<number[]>([]);
  const [text, setText] = useState("");
  const [kind, setKind] = useState<PackingKind>("BRING");
  const [formError, setFormError] = useState<string | null>(null);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!text.trim()) return;
    if (memberIds.length === 0) {
      setFormError("Choose who it's for");
      return;
    }
    setFormError(null);
    if (await onAdd(memberIds, text.trim(), kind)) setText("");
  }

  return (
    <form onSubmit={handleSubmit} className="mt-8 flex flex-col gap-3 rounded-xl bg-gray-900 p-6">
      <h3 className="text-lg font-medium text-white">Add a one-off for {dateLabel}</h3>
      <fieldset>
        <legend className="mb-2 text-sm text-gray-400">For</legend>
        <MemberChips members={members} selected={memberIds} onChange={setMemberIds} />
      </fieldset>
      <div className="flex flex-wrap gap-2">
        <label className="sr-only" htmlFor="packing-extra-kind">
          Kind
        </label>
        <select
          id="packing-extra-kind"
          value={kind}
          onChange={(e) => setKind(e.target.value as PackingKind)}
          className="rounded-lg bg-gray-800 px-4 py-3 text-lg text-white focus:outline-none focus:ring-2 focus:ring-gray-500"
        >
          {KIND_SECTIONS.map((s) => (
            <option key={s.kind} value={s.kind}>
              {s.icon} {s.label}
            </option>
          ))}
        </select>
        <input
          type="text"
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="e.g. £1 for the cake sale"
          aria-label="One-off item"
          maxLength={100}
          className="min-w-0 flex-1 rounded-lg bg-gray-800 px-4 py-3 text-lg text-white placeholder-gray-500 focus:outline-none focus:ring-2 focus:ring-gray-500"
        />
        <button
          type="submit"
          disabled={pending}
          className="rounded-lg bg-gray-700 px-5 py-3 text-lg text-white hover:bg-gray-600 disabled:opacity-50"
        >
          Add
        </button>
      </div>
      {formError && <p className="text-sm text-red-400">{formError}</p>}
    </form>
  );
}
