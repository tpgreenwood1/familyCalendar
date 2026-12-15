import { waitUntil } from "@vercel/functions";
import { logError } from "@/lib/log";

/**
 * Run work after the response has been sent -- the spec's `after()` from next/server.
 * This app is on Next.js 14.2, which doesn't ship `after()` (it's stable from Next 15), so
 * this uses Vercel's `waitUntil`, which is what `after()` is built on when deployed to
 * Vercel: the function stays alive (up to the route's maxDuration) until the promise
 * settles. On Next 15 this body can become `after(task)` with no call-site changes.
 * Outside Vercel (`next dev`), waitUntil is a no-op, so the promise just runs detached.
 */
export function runAfterResponse(label: string, task: () => Promise<void>): void {
  const promise = task().catch((error) => logError(`${label}.failed`, error));
  waitUntil(promise);
}
