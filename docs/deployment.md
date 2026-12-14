# Deployment runbook

Publish the tested image as `ghcr.io/dimensi/tg-trip-watcher:<full-commit-sha>`.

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
