import { createHmac, timingSafeEqual } from "node:crypto";

export function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

/** For the scheduler endpoints: accepts the Cloudflare Worker's `x-cron-secret` header or
 * Vercel Cron's `Authorization: Bearer <CRON_SECRET>`. False when CRON_SECRET is unset, so
 * a missing env var fails closed. */
export function isAuthorizedCron(request: Request): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  const header = request.headers.get("x-cron-secret");
  if (header && safeEqual(header, secret)) return true;
  const auth = request.headers.get("authorization");
  return !!auth && safeEqual(auth, `Bearer ${secret}`);
}

/** Meta's X-Hub-Signature-256: "sha256=" + hex HMAC-SHA256 of the raw request body, keyed
 * with the app secret. */
export function verifyMetaSignature(rawBody: string, header: string | null, appSecret: string): boolean {
  if (!header?.startsWith("sha256=")) return false;
  const expected = "sha256=" + createHmac("sha256", appSecret).update(rawBody, "utf8").digest("hex");
  return safeEqual(header, expected);
}
