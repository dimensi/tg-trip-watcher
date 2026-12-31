# Deployment runbook

Publish the tested image as `ghcr.io/dimensi/tg-trip-watcher:<full-commit-sha>`.

For normal `main` releases see the [private Coolify deployment runbook](coolify-deployment.md).
The production job reaches the private Coolify API through a pinned SSH tunnel.

## Publish from the release branch

Dispatch the `Deploy` workflow from
`dimensi/nnafranets/feature/add-travel-intelligence`. The build runs lint,
typecheck, offline tests and Docker release checks before publishing the tested
artifact with the workflow's `GITHUB_TOKEN`. The manual branch run publishes
only the full SHA tag. It leaves `latest` and the main deployment flow untouched.

## First start and replacement

1. Confirm the workflow passed for the intended SHA and the deployment host's
   registry identity can read that exact manifest.
2. Configure `BOT_TOKEN`, `TELEGRAM_API_ID`, `TELEGRAM_API_HASH` and an independently
   confirmed `TELEGRAM_OWNER_USER_ID` through protected runtime configuration.
3. Mount a persistent volume at `/app/data`. Verify configuration, Telegram
   session and SQLite access under the image's runtime user. Back up existing
   data and stop the old writer before starting the replacement.
4. In Coolify, use a native Docker Image application with a consistent container
   name to replace the single SQLite writer without overlap. Telegram polling
   needs no public route or published port. Disable automatic and preview
   deployments if using manual releases.
5. Set the image to the tested SHA. Verify the running revision, Docker health
   and operations readiness inside the container. SQLite schema recovery can
   require restoring a compatible backup.
6. Configure optional OpenAI parsing as described in [release.md](release.md).
   Keep runtime credentials in the deployment environment.

[Coolify Docker Image documentation](https://coolify.io/docs/applications/deployments/docker-image)

## Optional private Mini App

Set `TRIP_MINI_APP_URL` to the LAN HTTPS origin and `TRIP_MINI_APP_PORT` to
the application's internal HTTP port (default `3000`). Route to that port
through Coolify. When Caddy terminates TLS, use an HTTP domain in Coolify
and the external HTTPS origin in the app configuration. Leave host port
mappings empty. The app serves static assets
and owner-only data from the existing bot process. It checks the Telegram
signature and saved private-chat binding on every API request.

On the first rollout, leave `TRIP_MINI_APP_MENU` unset. From the intended
Telegram device's network, verify TLS and confirm the landing page loads. A
request without Telegram credentials to `/api/home` must return `401`. Then
set `TRIP_MINI_APP_MENU=1` and replace the container with the same tested
image. Verify the private chat menu button through the Bot API. Telegram
devices need access to the LAN origin. To remove a previously installed
Telegram chat menu button when disabling the app, restore that chat's
`default` menu through the Bot API before removing the route.

Search keywords and their skipped-post counter are stored in
`search-assistant.sqlite` in the existing data volume. Daily report schedules,
profile settings, and the separate OpenAI usage ledger stay in the same
backup boundary. Background alias generation sends only recognized route codes
to OpenAI. Departure aliases have a separate cache shared by searches with the
same origins; they never replace the owner's destination keywords. When OpenAI is configured,
the bound owner can request a draft directly from the bot or Mini App. The
assistant sends the description after removing recognized birth-date details;
the owner confirms the draft before anything is saved. This does not grant
consent to send children's birth dates to TEZ.
