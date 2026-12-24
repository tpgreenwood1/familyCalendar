/**
 * Client-safe to-do helpers (no Prisma import), shared by the API (lib/todos.ts), TodoBoard/
 * TodoColumn and the dashboard. Todo.dueDate is date-only, stored at UTC midnight
 * (docs/ASSISTANT_WEB.md §5.4), so every helper reads it in UTC; dates arrive as Date on the
 * server and as ISO strings after fetch(), so both are accepted.
 */

type DateInput = Date | string;

export type SortableTodo = {
  id: number;
  priority: boolean;
  dueDate: DateInput | null;
  createdAt: DateInput;
};

const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** YYYY-MM-DD -> the UTC-midnight Date stored in Todo.dueDate; null/undefined pass through. */
export function dueDateFromInput(date: string | null | undefined): Date | null | undefined {
  if (date == null) return date;
  return new Date(`${date}T00:00:00.000Z`);
}

/** Todo.dueDate -> YYYY-MM-DD (what an <input type="date"> holds), or null. */
export function dueDateKey(dueDate: DateInput | null | undefined): string | null {
  if (dueDate == null) return null;
  const date = new Date(dueDate);
  return Number.isNaN(date.getTime()) ? null : date.toISOString().slice(0, 10);
}

/** Today's date in the browser/server's local time, as YYYY-MM-DD -- the same local-time
 * approximation the dashboard uses (CLAUDE.md, Phase 9). */
export function localToday(now: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** "Mon 15 Dec"; the year is added when it isn't `today`'s year. */
export function formatDueDate(dueDate: DateInput, today?: string): string {
  const date = new Date(dueDate);
  const label = `${DAY_NAMES[date.getUTCDay()]} ${date.getUTCDate()} ${MONTH_NAMES[date.getUTCMonth()]}`;
  const year = date.getUTCFullYear();
  return today && Number(today.slice(0, 4)) !== year ? `${label} ${year}` : label;
}

/** Not completed and due before `today` (YYYY-MM-DD). Due today isn't overdue. */
export function isOverdue(todo: { completed: boolean; dueDate: DateInput | null }, today: string): boolean {
  const key = dueDateKey(todo.dueDate);
  return !todo.completed && key !== null && key < today;
}

/** Priority first, then due date (no date last), then oldest created (§5.4). */
export function compareTodos(a: SortableTodo, b: SortableTodo): number {
  if (a.priority !== b.priority) return a.priority ? -1 : 1;
  const aDue = dueDateKey(a.dueDate);
  const bDue = dueDateKey(b.dueDate);
  if (aDue !== bDue) {
    if (aDue === null) return 1;
    if (bDue === null) return -1;
    return aDue < bDue ? -1 : 1;
  }
  const created = new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
  return created !== 0 ? created : a.id - b.id;
}

export function sortTodos<T extends SortableTodo>(todos: T[]): T[] {
  return [...todos].sort(compareTodos);
}

/**
 * Optimistic cache update for a completion toggle: shared to-dos (same shareGroupId) all
 * flip together, matching what PATCH /api/todos/[id] does server-side.
 */
export function applyCompletion<T extends { id: number; completed: boolean; shareGroupId: string | null }>(
  todos: T[],
  id: number,
  completed: boolean
): T[] {
  const target = todos.find((t) => t.id === id);
  const group = target?.shareGroupId ?? null;
  return todos.map((t) => (t.id === id || (group !== null && t.shareGroupId === group) ? { ...t, completed } : t));
}
