# Coolify deployment runbook

GitHub Actions publishes the tested image to GHCR, then deploys its full SHA
through the [shared SSH tunnel workflow](https://github.com/dimensi/home-portal/blob/main/docs/deployment.md#github-actions-secrets)
used by [max-telegram-forwarder](https://github.com/dimensi/max-telegram-forwarder/blob/main/.github/workflows/deploy.yml).
Coolify stays private. No server-side release poller is needed.

## Safety gate

`Deploy` starts its `production` job only if the repository variable
`COOLIFY_DEPLOY_ENABLED` is exactly `true` and the ref is `main`. With the gate
off, checks and image publication still run. Deployments are serialized and
the job rejects a superseded SHA before opening the tunnel. Disable Coolify's
own source-push and preview deployments to avoid a second rollout.

Do not enable the variable merely to test the workflow. Application startup begins Telegram Bot API polling and resumes saved monitoring when the owner binding, saved session and selected channels are available. Recovered eligible work can produce notifications.

## Application contract

- Application type: Docker image
- Image: `ghcr.io/dimensi/tg-trip-watcher`
- Image tag: full Git commit SHA
- No published ports. Optional LAN proxy for the [private Mini App](deployment.md#optional-private-mini-app).
- Command: use the image default, which applies umask 077 and executes `node dist/index.js`
- Restart policy: `unless-stopped`
- Healthcheck: use the image default, `node dist/ops/healthcheck.js`, interval 30 seconds, timeout 5 seconds, 3 retries, 20-second start period
- Persistent storage: one new empty volume or bind mount at `/app/data`
- Runtime paths:
  - `SQLITE_PATH=/app/data/tours.db`
  - `CONFIG_PATH=/app/data/config.json`
  - Telegram user session: `/app/data/telegram.session`
- Required at boot: `BOT_TOKEN` and `TELEGRAM_OWNER_USER_ID` as a positive numeric Telegram user ID
- Required for Telegram user-session monitoring: `TELEGRAM_API_ID` and `TELEGRAM_API_HASH`
- Optional runtime settings: `LOG_LEVEL`, `MT_PROXY` and `OPS_SOCKET_PATH`. Keep the socket private and unpublished.

Keep the whole `/app/data` directory persistent, including SQLite sidecars and the optional Cohere ledger. The image runs as UID/GID 1000. Provision the mount before boot with private ownership and effective access, and keep existing data in place on upgrades. The previous VPS has no restorable data.

On upgrade from the direct watcher, the runtime preserves old tours and `sent_notifications` as history. Those receipts lack the recipient and canonical post identity used for deduplication, so the initial history window can send a previously notified post again. New verified receipts deduplicate subsequent replays across restarts.

Use a consistent container name or another single-instance strategy. Do not use rolling overlap: two instances would poll the same bot and may duplicate channel processing or notifications.

## GitHub Actions configuration

Create a `production` Environment restricted to the `main` branch, without
manual approval. Store these secrets only in that Environment:

- `COOLIFY_SSH_HOST`, `COOLIFY_SSH_PORT`, `COOLIFY_SSH_USER`: external SSH endpoint and account.
- `COOLIFY_SSH_KEY`: dedicated key restricted to forwarding to `127.0.0.1:8000`, with shell commands disabled.
- `COOLIFY_SSH_KNOWN_HOSTS`: pinned server public key for the external endpoint, verified over a trusted connection.
- `COOLIFY_APP_UUID`: this Docker Image application.
- `COOLIFY_TOKEN`: **this application only**, `read`, `write`, `deploy`, expiry **Never**.

The build uses `GITHUB_TOKEN` for GHCR; configure registry pull access in Coolify
and keep bot credentials there. The shared `scripts/coolify-tunnel.py` forwards
runner loopback port 18000 to the private API, checks host identity and requires
an unauthenticated 401. The cleanup step runs even on deployment failure.

## Activation and verification

Configure the [first start](deployment.md#first-start-and-replacement) with a
consistent container name and retained volume. Set `COOLIFY_DEPLOY_ENABLED=true`
at repository scope and push to `main` or dispatch `Deploy` there. Check the
**deploy** job, not just publication. It updates the SHA tag (never `latest`),
waits for the requested deployment to finish and verifies the configured image
and `running:healthy`. On an ambiguous failure inspect Coolify before retrying.

For a cutover or rollback, also verify on the host that only one container uses
the data volume, its image revision and digest match the release summary, and
`/ready` on the private operations socket returns 200. With the Mini App enabled,
Docker health alone checks liveness and the web UI, not Telegram readiness.

The Unix socket's `source` status describes Telegram attachment, the applied channel set, transport connectivity and reconciliation of the current checkpoints within the configured lookback. Optional TEZ/CBR outcomes appear separately under `/travel` → **Диагностика** after the last cycle. Missing FX leaves affected matches waiting for evidence.

To pause, set `COOLIFY_DEPLOY_ENABLED=false` and check for queued or active runs.
This does not interrupt an in-flight deployment. For rollback, after it settles,
select the previous full SHA in Coolify and redeploy with the same volume.
Verify database compatibility before rolling back across migrations.

## Owner, session and sources

Run `npm run login` on a trusted workstation with Node 24.24.0, the Telegram API credentials and `TELEGRAM_PHONE_NUMBER`. Enter the login code and password interactively. Install the saved session through a private transfer to `/app/data/telegram.session` with mode 0600 and UID/GID 1000. The container's config must refer to that path. Start one instance and have the configured owner send `/start` in the bot's private chat. A mismatched existing `chatId` prevents binding. With the service stopped, verify the intended owner and set the stored `chatId` to `null` before rebinding. Restart after replacing a session file in place.

Through `/travel`, create separate profiles for two adults and for the family with children. Enter each party's room allocation, dates and preferences. Leave the hard total budget unset for both profiles if you want eligible alerts. Exact-party totals remain unknown with the current entry, including when CBR rates are available. The bot can compare offers using their available evidence. Verified itinerary checkout requires independent booking and allocation evidence. Only configure approved Telegram channels. For manual intake, use **Добавить объявление**. Pasted text is local. Telegram links require the current user session and an applied channel peer at preview and confirmation. Confirmation admits the same revision shown in preview.

Keep `TRIP_TEZ=0`, `TRIP_CBR=0`, `TRIP_COHERE_A=0` and `TRIP_COHERE_F=0` for local operation. For an explicit opt-in, use the source settings in [.env.example](../.env.example). TEZ requires provider IDs and bounded price settings. Family searches also require the profile's separate consent to send children's dates of birth and a provider-verified single-room occupancy entry. Keep personal data out of environment settings. [Family search and pricing](sources-runtime.md#scheduled-tez-searches) CBR defaults to USD and EUR with same-date rates. For Cohere, provision the dedicated key and attestation, configure daily and monthly USD and attempt limits, and keep the shared ledger alongside the trip database or set an explicit durable `TRIP_COHERE_LEDGER_PATH`. A requires an exact allowlisted public revision and a live approved mapping. An edit requires its own approval with the stored hash and ordering fields. [Configuration details](../README.md#optional-sources-and-model-budget).

## Restore

Stop the running instance before replacing its mount. For a session-backed instance, restore the trip DB, config and session to private staging with the bundle commands. [Backup and restore](operations.md#backup-and-restore).

For a bot-only instance without a session, take a private snapshot of the stopped data directory with the JSON config, trip database and any SQLite sidecars together. Restore that snapshot into private staging. The bundle command requires a session file, so use the directory snapshot for this setup. If Cohere was enabled, restore its corresponding stopped ledger snapshot and sidecars too, including any ledger outside the data mount.

Check SQLite integrity, permissions and the owner binding before switching mounts. For session-backed monitoring, also check the configured session path and permissions. Preserve the previous mount for rollback. Start only the recovered instance and verify readiness and saved profiles. For an active Telegram catalog, verify checkpoint recovery.
