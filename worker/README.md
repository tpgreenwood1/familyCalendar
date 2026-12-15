# Scheduler Worker

Calls `POST $APP_URL/api/cron/tick` every 5 minutes with the `x-cron-secret` header.

Deploy: set `APP_URL` in `wrangler.toml`, then from this folder run
`npx wrangler secret put CRON_SECRET` (same value as the app's `CRON_SECRET`) and
`npx wrangler deploy`. Check it with `npx wrangler tail`.
