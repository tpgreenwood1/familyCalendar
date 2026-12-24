"use client";

import { useState } from "react";
import type { FamilyMember, Todo } from "@prisma/client";
import { getFamilyMemberColor } from "@/lib/familyMemberColors";
import { dueDateKey, formatDueDate, isOverdue, localToday, sortTodos } from "@/lib/todoFormat";

export default function TodoColumn({
  member,
  todos,
  onAdd,
  onEdit,
  onToggle,
  onTogglePriority,
  onDelete,
}: {
  member: FamilyMember;
  todos: Todo[];
  onAdd: (userId: number, text: string, dueDate: string | null) => Promise<boolean>;
  onEdit: (id: number, patch: { text?: string; dueDate?: string | null }) => Promise<boolean>;
  onToggle: (id: number, completed: boolean) => void;
  onTogglePriority: (id: number, priority: boolean) => void;
  onDelete: (id: number) => void;
}) {
  const [text, setText] = useState("");
  const [dueDate, setDueDate] = useState("");
  const [editingId, setEditingId] = useState<number | null>(null);
  const [editText, setEditText] = useState("");
  const [editDueDate, setEditDueDate] = useState("");
  const [showCompleted, setShowCompleted] = useState(false);

  const color = getFamilyMemberColor(member.color);
  const today = localToday();

  // Priority -> due date (no date last) -> created (docs/ASSISTANT_WEB.md §5.4).
  const active = sortTodos(todos.filter((t) => !t.completed));
  const completed = todos.filter((t) => t.completed);

  async function handleAdd(e: React.FormEvent) {
    e.preventDefault();
    if (!text.trim()) return;

    const success = await onAdd(member.id, text, dueDate || null);
    if (success) {
      setText("");
      setDueDate("");
    }
  }

  function startEdit(todo: Todo) {
    setEditingId(todo.id);
    setEditText(todo.text);
    setEditDueDate(dueDateKey(todo.dueDate) ?? "");
  }

  async function commitEdit(todo: Todo) {
    const trimmed = editText.trim();
    const patch: { text?: string; dueDate?: string | null } = {};
    if (trimmed && trimmed !== todo.text) patch.text = trimmed;
    const nextDue = editDueDate || null;
    if (nextDue !== dueDateKey(todo.dueDate)) patch.dueDate = nextDue;

    if (Object.keys(patch).length === 0) {
      setEditingId(null);
      return;
    }
    const success = await onEdit(todo.id, patch);
    if (success) setEditingId(null);
  }

  function renderTodo(todo: Todo) {
    const isEditing = editingId === todo.id;
    const overdue = isOverdue(todo, today);

    return (
      <li
        key={todo.id}
        className={`flex items-center gap-3 border-b border-gray-800 py-4 ${
          todo.priority && !todo.completed ? "-mx-3 rounded-lg border-b-0 bg-amber-500/10 px-3" : ""
        }`}
      >
        <input
          type="checkbox"
          checked={todo.completed}
          onChange={(e) => onToggle(todo.id, e.target.checked)}
          aria-label={`Mark "${todo.text}" as ${todo.completed ? "not done" : "done"}`}
          className="h-8 w-8 shrink-0 accent-gray-500"
        />

        {isEditing ? (
          <form
            className="flex min-w-0 flex-1 flex-col gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              commitEdit(todo);
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape") setEditingId(null);
            }}
          >
            <input
              autoFocus
              type="text"
              value={editText}
              onChange={(e) => setEditText(e.target.value)}
              aria-label="To-do text"
              className="min-w-0 rounded-lg bg-gray-800 px-3 py-1 text-base text-white focus:outline-none focus:ring-2 focus:ring-gray-500"
            />
            <div className="flex items-center gap-2">
              <label className="flex min-w-0 flex-1 items-center gap-2 text-xs text-gray-400">
                Due
                <input
                  type="date"
                  value={editDueDate}
                  onChange={(e) => setEditDueDate(e.target.value)}
                  className="min-w-0 flex-1 rounded-lg bg-gray-800 px-2 py-1 text-sm text-white [color-scheme:dark] focus:outline-none focus:ring-2 focus:ring-gray-500"
                />
              </label>
              <button type="submit" className="rounded-lg bg-gray-700 px-3 py-1 text-sm text-white hover:bg-gray-600">
                Save
              </button>
              <button
                type="button"
                onClick={() => setEditingId(null)}
                className="rounded-lg px-2 py-1 text-sm text-gray-400 hover:bg-gray-800 hover:text-white"
              >
                Cancel
              </button>
            </div>
          </form>
        ) : (
          <button
            type="button"
            onClick={() => !todo.completed && startEdit(todo)}
            className="min-w-0 flex-1 text-left"
          >
            <span
              className={`block truncate text-base ${todo.completed ? "text-gray-500 line-through" : "text-white"}`}
            >
              {todo.text}
            </span>
            {(todo.dueDate || todo.shareGroupId) && (
              <span className="mt-0.5 flex flex-wrap items-center gap-2 text-xs">
                {todo.dueDate && (
                  <span className={overdue ? "font-medium text-red-400" : "text-gray-500"}>
                    {overdue ? "overdue · " : ""}due {formatDueDate(todo.dueDate, today)}
                  </span>
                )}
                {todo.shareGroupId && (
                  <span
                    className="rounded-full bg-gray-800 px-2 py-0.5 text-gray-400"
                    title="Shared to-do: ticking it off here ticks it off for everyone it's shared with"
                  >
                    👥 shared
                  </span>
                )}
              </span>
            )}
          </button>
        )}

        {!todo.completed && !isEditing && (
          <button
            type="button"
            onClick={() => onTogglePriority(todo.id, !todo.priority)}
            aria-label={todo.priority ? `Unmark "${todo.text}" as priority` : `Mark "${todo.text}" as priority`}
            className={`shrink-0 rounded-lg px-2 py-1 text-xl ${
              todo.priority ? "text-amber-400" : "text-gray-600 hover:text-amber-400"
            }`}
          >
            {todo.priority ? "★" : "☆"}
          </button>
        )}

        {!isEditing && (
          <button
            type="button"
            onClick={() => onDelete(todo.id)}
            aria-label={`Remove "${todo.text}"`}
            className="shrink-0 rounded-lg px-3 py-2 text-sm text-gray-400 hover:bg-gray-800 hover:text-white"
          >
            Remove
          </button>
        )}
      </li>
    );
  }

  return (
    <div
      className={`w-80 shrink-0 rounded-xl border-t-4 bg-gray-900 p-6 ${color.accent}`}
    >
      <h2 className="mb-6 text-2xl font-medium text-white">{member.name}</h2>

      <form onSubmit={handleAdd} className="flex flex-col gap-2">
        <div className="flex gap-2">
          <input
            type="text"
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="Add a to-do..."
            aria-label={`Add a to-do for ${member.name}`}
            className="min-w-0 flex-1 rounded-lg bg-gray-800 px-4 py-3 text-lg text-white placeholder-gray-500 focus:outline-none focus:ring-2 focus:ring-gray-500"
          />
          <button
            type="submit"
            className="rounded-lg bg-gray-700 px-5 py-3 text-lg text-white hover:bg-gray-600"
          >
            Add
          </button>
        </div>
        <label className="flex items-center gap-2 text-sm text-gray-400">
          Due (optional)
          <input
            type="date"
            value={dueDate}
            onChange={(e) => setDueDate(e.target.value)}
            className="min-w-0 flex-1 rounded-lg bg-gray-800 px-3 py-1 text-sm text-white [color-scheme:dark] focus:outline-none focus:ring-2 focus:ring-gray-500"
          />
        </label>
      </form>

      <ul className="mt-4">{active.map(renderTodo)}</ul>

      {active.length === 0 && (
        <p className="mt-4 text-sm text-gray-500">Nothing to do.</p>
      )}

      {completed.length > 0 && (
        <div className="mt-4">
          <button
            type="button"
            onClick={() => setShowCompleted((v) => !v)}
            className="text-sm text-gray-500 hover:text-gray-300"
          >
            {showCompleted ? "Hide" : "Show"} completed ({completed.length})
          </button>
          {showCompleted && <ul className="mt-2">{completed.map(renderTodo)}</ul>}
        </div>
      )}
    </div>
  );
}
