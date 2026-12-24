/**
 * Client-side fetch for this app's JSON API: sends `body` as JSON and throws an Error carrying
 * the server's `{ error }` message (lib/api-errors.ts) on a non-2xx response, so forms can show
 * "a packing rule with that name already exists" rather than a generic failure.
 */
export async function fetchJson<T>(
  url: string,
  init: { method?: string; body?: unknown } = {}
): Promise<T> {
  const res = await fetch(url, {
    method: init.method ?? "GET",
    headers: init.body !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const message = data && typeof data.error === "string" ? data.error : "Something went wrong";
    throw new Error(message.charAt(0).toUpperCase() + message.slice(1));
  }
  return data as T;
}
