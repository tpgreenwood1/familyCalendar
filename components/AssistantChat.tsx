"use client";

import { useState } from "react";
import Link from "next/link";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { HistoryBatch, InterpretResult } from "@/lib/assistant/web";
import type { ToolCall } from "@/lib/assistant/tools";
import type { RosterMember } from "@/lib/rosterMember";
import { fetchJson } from "@/lib/fetchJson";
import { subscribeToFamilyEvents } from "@/lib/realtime";
import { ASSISTANT_TOUCHED_QUERY_KEYS, buildApplyRequest, resultLinks } from "@/lib/assistantDrafts";
import AssistantDraftCard, { isForcedOff, type ClientDraft } from "@/components/AssistantDraftCard";

/**
 * The web assistant (docs/ASSISTANT_WEB.md §8.2): paste a document and/or type a message, review
 * the drafts, apply the ticked ones. The conversation lives only in this component's state --
 * nothing is persisted, and a reload clears it (D8).
 */

const HISTORY_QUERY_KEY = ["assistant-history"];
const MAX_DOCUMENT = 30_000;
const MAX_MESSAGE = 2_000;

type Turn = {
  role: "user" | "assistant";
  /** What's shown in the conversation. */
  display: string;
  /** What's sent back as history: never the pasted document itself. */
  text: string;
  options?: string[];
};

type ApplyOutcome = {
  batchId: string;
  summaries: string[];
  links: { href: string; label: string }[];
  undone: boolean;
};

/** POST that hands back the body on a non-2xx too (apply's 422 carries per-draft errors). */
async function postJson<T>(url: string, body: unknown): Promise<{ ok: boolean; status: number; data: T & { error?: string } }> {
  const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

function capitalised(message: string | undefined, fallback: string): string {
  const m = message || fallback;
  return m.charAt(0).toUpperCase() + m.slice(1);
}

export default function AssistantChat({ members }: { members: RosterMember[] }) {
  const queryClient = useQueryClient();
  const [document, setDocument] = useState("");
  const [message, setMessage] = useState("");
  const [turns, setTurns] = useState<Turn[]>([]);
  const [drafts, setDrafts] = useState<ClientDraft[]>([]);
  const [outcome, setOutcome] = useState<ApplyOutcome | null>(null);
  const [error, setError] = useState<string | null>(null);

  const { data: history = [] } = useQuery({
    queryKey: HISTORY_QUERY_KEY,
    queryFn: () => fetchJson<HistoryBatch[]>("/api/assistant/history"),
    refetchInterval: subscribeToFamilyEvents(),
  });

  function invalidateTouched() {
    for (const queryKey of ASSISTANT_TOUCHED_QUERY_KEYS) queryClient.invalidateQueries({ queryKey });
  }

  const interpret = useMutation({
    mutationFn: async (input: { message: string; document: string }) => {
      const res = await postJson<InterpretResult>("/api/assistant/interpret", {
        ...input,
        history: turns.slice(-8).map((t) => ({ role: t.role, text: t.text })),
      });
      if (!res.ok) throw new Error(capitalised(res.data.error, "Something went wrong"));
      return res.data;
    },
    onMutate: (input) => {
      setError(null);
      const pasted = input.document.trim() ? `📄 Pasted text (${input.document.trim().length.toLocaleString("en-GB")} characters)` : "";
      setTurns((prev) => [
        ...prev,
        {
          role: "user",
          display: [pasted, input.message.trim()].filter(Boolean).join("\n"),
          text: input.message.trim() || "(pasted a document)",
        },
      ]);
    },
    onSuccess: (result) => {
      const proposed = result.drafts.length
        ? `Proposed changes for review:\n${result.drafts.map((d) => `- ${d.summary}`).join("\n")}`
        : "";
      const display = result.replies.join("\n\n") || (result.drafts.length ? "Here's what I found. Tick what you want and press Apply." : "");
      setTurns((prev) => [
        ...prev,
        {
          role: "assistant",
          display,
          text: [result.replies.join("\n\n"), proposed].filter(Boolean).join("\n\n") || display,
          options: result.options.length ? result.options : undefined,
        },
      ]);
      setDrafts((prev) => [...prev, ...result.drafts.map((d) => ({ ...d, edited: false, errors: [] }))]);
      setDocument("");
      setMessage("");
    },
    onError: (err: Error) => {
      setError(err.message);
      setTurns((prev) => prev.slice(0, -1)); // drop the turn that failed, keep the inputs to retry
    },
  });

  const selected = drafts.filter((d) => d.selected && !isForcedOff(d));

  const apply = useMutation({
    mutationFn: async () => {
      const request = buildApplyRequest(selected);
      const res = await postJson<{ batchId: string; summaries: string[]; drafts?: { index: number; errors: string[] }[] }>(
        "/api/assistant/apply",
        { drafts: request.calls }
      );
      return { res, request, applied: selected };
    },
    onMutate: () => setError(null),
    onSuccess: ({ res, request, applied }) => {
      if (!res.ok) {
        setError(capitalised(res.data.error, "Nothing was changed"));
        const errorsById = new Map<string, string[]>();
        for (const entry of res.data.drafts ?? []) {
          for (const id of request.draftIds[entry.index] ?? []) errorsById.set(id, entry.errors);
        }
        setDrafts((prev) => prev.map((d) => ({ ...d, errors: errorsById.get(d.id) ?? [] })));
        return;
      }
      const appliedIds = new Set(applied.map((d) => d.id));
      setDrafts((prev) => prev.filter((d) => !appliedIds.has(d.id)));
      setOutcome({
        batchId: res.data.batchId,
        summaries: res.data.summaries,
        links: resultLinks(applied.map((d) => d.call)),
        undone: false,
      });
      invalidateTouched();
    },
    onError: (err: Error) => setError(err.message || "Something went wrong"),
  });

  const undo = useMutation({
    mutationFn: (batchId: string) => fetchJson<{ summaries: string[] }>("/api/assistant/undo", { method: "POST", body: { batchId } }),
    onMutate: () => setError(null),
    onSuccess: (_data, batchId) => {
      setOutcome((prev) => (prev && prev.batchId === batchId ? { ...prev, undone: true } : prev));
      invalidateTouched();
    },
    onError: (err: Error) => {
      setError(err.message);
      queryClient.invalidateQueries({ queryKey: HISTORY_QUERY_KEY });
    },
  });

  function send() {
    if (interpret.isPending || (!document.trim() && !message.trim())) return;
    interpret.mutate({ message, document });
  }

  function updateDraft(next: ClientDraft) {
    setDrafts((prev) => prev.map((d) => (d.id === next.id ? next : d)));
  }

  /** "We always have this": untick the row and propose a pantry memory for review. */
  function alwaysHave(draftId: string, name: string) {
    const call: ToolCall = { name: "remember", input: { text: name, category: "pantry" } };
    setDrafts((prev) => [
      ...prev.map((d) => (d.id === draftId ? { ...d, selected: false } : d)),
      ...(prev.some((d) => d.call.name === "remember" && d.call.input.text === name && d.call.input.category === "pantry")
        ? []
        : [{ id: crypto.randomUUID(), call, summary: `Remember: we always have ${name}`, warnings: [], selected: true, edited: false, errors: [] }]),
    ]);
  }

  const lastAssistant = turns.length && turns[turns.length - 1].role === "assistant" ? turns.length - 1 : -1;

  return (
    <div className="mx-auto w-full max-w-3xl pb-28">
      <p className="mb-4 text-sm text-gray-500">
        Pasted text is sent to OpenAI to interpret and isn&apos;t stored. Nothing changes until you press Apply.{" "}
        <Link href="/assistant/memory" className="text-gray-400 underline hover:text-white">
          What the assistant remembers
        </Link>
      </p>

      {turns.length > 0 && (
        <ol className="mb-6 space-y-3" aria-live="polite">
          {turns.map((turn, i) => (
            <li key={i} className={turn.role === "user" ? "flex justify-end" : "flex justify-start"}>
              <div
                className={`max-w-[85%] whitespace-pre-line rounded-2xl px-4 py-2 text-sm ${
                  turn.role === "user" ? "bg-sky-700 text-white" : "bg-gray-800 text-gray-100"
                }`}
              >
                {turn.display}
                {turn.options && i === lastAssistant && (
                  <div className="mt-2 flex flex-wrap gap-2">
                    {turn.options.map((option) => (
                      <button
                        key={option}
                        type="button"
                        disabled={interpret.isPending}
                        className="rounded-full bg-gray-700 px-3 py-1 text-sm text-white hover:bg-gray-600 disabled:opacity-50"
                        onClick={() => interpret.mutate({ message: option, document: "" })}
                      >
                        {option}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </li>
          ))}
          {interpret.isPending && <li className="text-sm text-gray-500">Reading…</li>}
        </ol>
      )}

      <form
        className="space-y-3 rounded-2xl bg-gray-900 p-4"
        onSubmit={(e) => {
          e.preventDefault();
          send();
        }}
      >
        <label className="block">
          <span className="sr-only">Paste an email, booking or recipe</span>
          <textarea
            className="h-40 w-full resize-y rounded-lg border border-gray-700 bg-gray-800 p-3 text-sm text-white placeholder:text-gray-500"
            placeholder="Paste an email, booking or recipe"
            value={document}
            maxLength={MAX_DOCUMENT}
            onChange={(e) => setDocument(e.target.value)}
          />
        </label>
        <div className="flex gap-2">
          <label className="flex-1">
            <span className="sr-only">Anything to add?</span>
            <input
              className="w-full rounded-lg border border-gray-700 bg-gray-800 px-3 py-2 text-sm text-white placeholder:text-gray-500"
              placeholder="Anything to add? e.g. this is for Sam, or just type a request"
              value={message}
              maxLength={MAX_MESSAGE}
              onChange={(e) => setMessage(e.target.value)}
            />
          </label>
          <button
            type="submit"
            disabled={interpret.isPending || (!document.trim() && !message.trim())}
            className="rounded-lg bg-sky-600 px-4 py-2 text-sm font-medium text-white hover:bg-sky-500 disabled:opacity-50"
          >
            {interpret.isPending ? "Reading…" : "Send"}
          </button>
        </div>
      </form>

      {error && (
        <p role="alert" className="mt-4 text-sm text-red-400">
          {error}
        </p>
      )}

      {outcome && (
        <section className="mt-6 rounded-2xl border border-emerald-500/40 bg-gray-900 p-4">
          <h2 className="font-medium text-white">{outcome.undone ? "Undone" : "Done ✅"}</h2>
          <ul className={`mt-2 space-y-1 text-sm ${outcome.undone ? "text-gray-500 line-through" : "text-gray-200"}`}>
            {outcome.summaries.map((s, i) => (
              <li key={i}>• {s}</li>
            ))}
          </ul>
          <div className="mt-3 flex flex-wrap items-center gap-4 text-sm">
            {outcome.links.map((link) => (
              <Link key={link.href} href={link.href} className="text-sky-400 hover:text-sky-300">
                {link.label} →
              </Link>
            ))}
            {!outcome.undone && (
              <button
                type="button"
                disabled={undo.isPending}
                className="text-gray-400 hover:text-white disabled:opacity-50"
                onClick={() => undo.mutate(outcome.batchId)}
              >
                Undo
              </button>
            )}
          </div>
        </section>
      )}

      {drafts.length > 0 && (
        <section className="mt-6">
          <div className="mb-3 flex items-center justify-between">
            <h2 className="text-lg font-light tracking-wide text-white">Proposed changes</h2>
            <button type="button" className="text-sm text-gray-500 hover:text-white" onClick={() => setDrafts([])}>
              Clear all
            </button>
          </div>
          <ul className="space-y-3">
            {drafts.map((draft) => (
              <AssistantDraftCard
                key={draft.id}
                draft={draft}
                members={members}
                onChange={updateDraft}
                onDismiss={() => setDrafts((prev) => prev.filter((d) => d.id !== draft.id))}
                onAlwaysHave={(name) => alwaysHave(draft.id, name)}
              />
            ))}
          </ul>
        </section>
      )}

      <RecentChanges history={history} onUndo={(id) => undo.mutate(id)} undoing={undo.isPending} />

      {drafts.length > 0 && (
        <div className="fixed inset-x-0 bottom-0 z-10 border-t border-gray-800 bg-gray-950/95 px-6 py-4 backdrop-blur">
          <div className="mx-auto flex max-w-3xl items-center justify-between gap-4">
            <p className="text-sm text-gray-400">
              {selected.length} of {drafts.length} ticked
            </p>
            <button
              type="button"
              disabled={selected.length === 0 || apply.isPending}
              className="rounded-lg bg-emerald-600 px-5 py-2 font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
              onClick={() => apply.mutate()}
            >
              {apply.isPending ? "Applying…" : `Apply ${selected.length} selected`}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

const CHANNEL_LABEL: Record<HistoryBatch["channel"], string> = { web: "web", telegram: "Telegram", whatsapp: "WhatsApp" };

function RecentChanges({
  history,
  onUndo,
  undoing,
}: {
  history: HistoryBatch[];
  onUndo: (batchId: string) => void;
  undoing: boolean;
}) {
  if (history.length === 0) return null;
  return (
    <section className="mt-10">
      <h2 className="mb-3 text-lg font-light tracking-wide text-white">Recent assistant changes</h2>
      <ul className="space-y-2">
        {history.map((batch) => (
          <li key={batch.batchId} className="rounded-xl bg-gray-900 px-4 py-3 text-sm">
            <div className="flex items-center justify-between gap-3 text-gray-500">
              <span>
                {batch.who} · {CHANNEL_LABEL[batch.channel]} ·{" "}
                {new Date(batch.at).toLocaleString("en-GB", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}
                {batch.undone && " · undone"}
              </span>
              {batch.canUndo && (
                <button type="button" disabled={undoing} className="text-gray-400 hover:text-white disabled:opacity-50" onClick={() => onUndo(batch.batchId)}>
                  Undo
                </button>
              )}
            </div>
            <ul className={`mt-1 ${batch.undone ? "text-gray-500 line-through" : "text-gray-200"}`}>
              {batch.summaries.map((s, i) => (
                <li key={i}>• {s}</li>
              ))}
            </ul>
          </li>
        ))}
      </ul>
    </section>
  );
}
