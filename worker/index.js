/**
 * Scheduler for the family calendar (docs/ASSISTANT.md). Vercel Hobby cron runs at most
 * once a day, so this Cloudflare Worker's cron trigger (every 5 minutes, see wrangler.toml)
 * calls the app's idempotent reminder tick instead.
 */
export default {
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(tick(env));
  },

  // Manual trigger for testing: `curl -X POST https://<worker>.workers.dev -H "x-cron-secret: ..."`.
  async fetch(request, env) {
    if (request.method !== "POST" || request.headers.get("x-cron-secret") !== env.CRON_SECRET) {
      return new Response("not found", { status: 404 });
    }
    const res = await tick(env);
    return new Response(await res.text(), { status: res.status });
  },
};

async function tick(env) {
  const res = await fetch(`${env.APP_URL.replace(/\/$/, "")}/api/cron/tick`, {
    method: "POST",
    headers: { "x-cron-secret": env.CRON_SECRET },
  });
  if (!res.ok) console.error(`tick failed: ${res.status}`);
  return res;
}
