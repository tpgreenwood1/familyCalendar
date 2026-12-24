/**
 * Points the Telegram bot at the app's webhook (docs/ASSISTANT.md "Telegram"). Run once
 * per domain, after TELEGRAM_BOT_TOKEN and TELEGRAM_WEBHOOK_SECRET are set both in Vercel
 * and in the local .env (same values):
 *
 *   npx ts-node scripts/telegram-set-webhook.ts https://<your-domain>
 *
 * Standalone (no @/ alias, no Prisma): plain fetch against the Bot API.
 */

type ApiResult<T> = { ok: boolean; result?: T; description?: string };

async function api<T>(token: string, method: string, body: Record<string, unknown> = {}): Promise<T> {
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = (await res.json()) as ApiResult<T>;
  if (!json.ok) throw new Error(`${method} failed: ${json.description ?? res.status}`);
  return json.result as T;
}

async function main() {
  // Node 21.7+: load .env without a dotenv dependency.
  try {
    (process as NodeJS.Process & { loadEnvFile?: (path?: string) => void }).loadEnvFile?.(".env");
  } catch {
    // no .env -- rely on the shell environment
  }

  const base = process.argv[2];
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const secret = process.env.TELEGRAM_WEBHOOK_SECRET;
  if (!base || !token || !secret) {
    console.error(
      "Usage: npx ts-node scripts/telegram-set-webhook.ts https://<your-domain>\n" +
        "Needs TELEGRAM_BOT_TOKEN and TELEGRAM_WEBHOOK_SECRET in .env or the environment."
    );
    process.exit(1);
  }
  const url = new URL(base);
  if (url.protocol !== "https:") throw new Error("Telegram webhooks must be https");
  if (!url.pathname.startsWith("/api/telegram/webhook")) url.pathname = "/api/telegram/webhook";

  const me = await api<{ username: string }>(token, "getMe");
  await api(token, "setWebhook", {
    url: url.toString(),
    secret_token: secret,
    allowed_updates: ["message", "callback_query"],
    drop_pending_updates: true,
  });
  const info = await api<{ url: string; pending_update_count: number; last_error_message?: string }>(
    token,
    "getWebhookInfo"
  );
  console.log(`Bot @${me.username} now delivers to ${info.url}`);
  console.log(`Open https://t.me/${me.username} and press Start.`);
  if (info.last_error_message) console.log(`(Last delivery error reported by Telegram: ${info.last_error_message})`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
