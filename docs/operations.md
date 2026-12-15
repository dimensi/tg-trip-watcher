# Operations

Select the exact Node version in `.node-version` (currently 24.24.0) with your local version manager or put that release's binary directory first on your command's `PATH`. Confirm the selected version with `node --version`. CI and the release workflow both read `.node-version`. The package engine range allows Node versions from 24.22 up to 25, exclusive.

After switching Node versions, run a clean `npm ci --no-audit` to reinstall native addons for the selected runtime. To verify a source rebuild of the locked `better-sqlite3` 11.10.0, run `npm_config_build_from_source=true npm ci --no-audit --foreground-scripts` with a C/C++ toolchain. Set `npm_config_nodedir` to a directory containing version-matched Node headers if they are already available locally.

Node.js issue #65446 reports an `ObjectWrap` cleanup hook backport regression, and the 24.22.0 release notes list the addon cleanup hook registry change (#63985) and a cleanup hook use-after-free fix (#65630). These upstream changes motivate the engine floor. Diagnosing a specific crash requires evidence from the affected process. A local source-build check exercises the selected runtime, headers and platform. The release workflow exercises the Linux image separately. [Node.js issue #65446](https://github.com/nodejs/node/issues/65446) · [Node.js 24.22.0 release notes](https://nodejs.org/en/blog/release/v24.22.0)

Run `npm run lint`, `npm run typecheck`, `npm test` and `npm run build`. The test runner sorts explicit paths from all of `src`, including `src/index.test.ts` and deeper integration and migration tests. Name external-service tests `*.live.test.ts`. The default runner excludes those files, strips credentials and paid flags, blocks the runtime entry point, replaces dotenv with a no-op and supplies synthetic credentials and temporary data paths. CI runs the full suite under a Linux seccomp filter that rejects IP sockets, including loopback, and allows Unix sockets. On Linux with libseccomp installed, the same command is `python3 scripts/no-ip.py npm test`. Inject providers and use in-memory or temporary databases for offline tests. `npm run test:llm-live` is an explicit opt-in.

`sh scripts/check-docker.sh` validates both Compose models with temporary empty env files, builds the image and runs a network-disabled fixture as UID 1000. The fixture checks the native SQLite module and Docker's readiness command while simulating startup, readiness and a failing DB. Image build and dependency installation can fetch public artifacts. The fixture runs with disposable storage and never starts the watcher.

The npm scripts `login` and `compare` point to `src/cli/login.ts` and `src/llm/comparisonCli.ts`. They become available when their corresponding changes are integrated. CI and the production image do not invoke either script.

Run `umask 077` before `npm run login` in a local interactive terminal with `TELEGRAM_PHONE_NUMBER`, `TELEGRAM_API_ID` and `TELEGRAM_API_HASH`. Set `CONFIG_PATH` or `MT_PROXY` if needed. The bot separately requires `BOT_TOKEN` and `TELEGRAM_OWNER_USER_ID`, the positive numeric Telegram user ID of the owner. With the watcher stopped, deliberately set a legacy `chatId` belonging to a different account to JSON `null`. The owner can then bind the private chat with `/start`. An existing session must belong to the watcher process user and have mode 0600. If you cannot verify the session's provenance, preserve it separately and use local login again.

`npm run compare` defaults to a deterministic mock with a synthetic corpus. A custom `--corpus` expects a JSON array of `{text, expected}` rows containing offer facts. Remove contact details, URLs, private identifiers and traveler data. An explicitly live run requires `--live`, `--models`, `--budget`, `--ledger`, `--route-registry /absolute/local/verified-routes.mjs` and a dedicated `OPENROUTER_COMPARISON_API_KEY`. The registry must be a trusted local module with a named `getVerifiedOpenRouterRoute(model)` export. For each model, it must provide verified pinned-route policy, an input upper bound that covers framing and schema, the output schema, and eligibility to receive public data. Keep credentials in the comparison process environment. The comparison CLI does not load `.env`. Keep the persistent ledger in private storage. Run `npm run compare -- --help` for the corpus, model rates and budget schemas.

## Runtime health and metrics

The travel bootstrap in `src/runtime/bootstrap.ts` publishes operations in the watcher process. The final runtime entry point must call `runTravelRuntime` with A2's parser, geography and exact public-payload approval, plus E2's host factory for structured authorization, manual preview and source scheduling.

The socket serves `GET /live`, `GET /ready` and `GET /metrics`. Readiness requires a successful Bot API `getUpdates` and healthy local DB, queue, parser and notifications. Each poll allows 30 seconds of server wait within a 40-second transport deadline. Polling retries degrade readiness until an update request succeeds again. Startup requires a valid owner ID. An unbound install or an owner with no configured channels can run in bot-only mode. A stored chat for another account keeps readiness unavailable until the binding is explicitly migrated. For a bound owner with configured channels, readiness requires the latest channel set to apply and its source to be healthy. An invalid channel edit keeps readiness unavailable while previously authorized intake continues. Shutdown joins offset confirmation with a one-second request deadline. The optional LLM probe reports local route status and permits local fallback to remain ready. Health checks issue no Telegram or provider requests.

Both the publisher and probe default to `/tmp/tg-trip-watcher/ops.sock`. An explicit `OPS_SOCKET_PATH` must be an absolute Unix socket file path. Its parent directory must be private and writable by the application. The default Docker command clears the previous default socket before starting the process. With a custom path, provision its private parent and clear stale sockets only after the previous process has stopped.

Without the Mini App, Docker health still requires `/ready` to return HTTP 200 on the socket. When `TRIP_MINI_APP_URL` enables the Mini App, Docker health instead requires HTTP 200 from both the socket's `/live` and `http://127.0.0.1:<TRIP_MINI_APP_PORT>/` (default port `3000`). This keeps the Mini App routed when watcher readiness degrades; `/ready` still reports that degradation for operators. A failed or timed-out probe makes Docker mark the check unsuccessful.

Metrics count operations using the fixed source, queue, db, llm, parser and notifications component labels and success, failure, retry and skipped outcomes. Use `record(component, outcome)` at the corresponding operation boundary. Counters reset on restart. Responses contain fixed statuses and aggregate counters, with no IDs, URLs, message content, credentials or exception details. To query locally from the same UID, use `curl --unix-socket /tmp/tg-trip-watcher/ops.sock http://localhost/ready`.

## Private storage

The image runs as `node` (UID/GID 1000) with umask 077. New image-managed data starts in `/app/data` with mode 0700. Local Compose keeps its existing named volume and deploy Compose keeps `/data/tg-trip-watcher/data` as a bind mount. Provision that directory before deployment. With the watcher stopped, inspect existing data ownership and migrate it to UID/GID 1000 as needed. Apply 0700 to private data directories and 0600 to the DB, existing SQLite sidecars, JSON config and Telegram session. Resolve host UID mapping first if Docker uses user namespaces. Keep the env file private on the host. Store any custom DB, config and session locations in private storage accessible to the app user. Existing Docker volumes retain their current ownership and ACLs. Inspect effective access under the mapped service UID and verify that other users have no access through inherited ACLs. Check the host parent directories, mount root and stored files. Qualify the volume backend for ownership, effective ACL enforcement, atomic rename and SQLite WAL locking and shared-memory semantics before using it for private data.

## Backup and restore

Build first. Explicitly pass the actual DB, config and session paths, including the session path configured in JSON. Use a new destination directory inside a private backup root. Verify its parent and inherited ACLs before creating a bundle. POSIX modes 0700 and 0600 alone do not rule out additional ACL grants.

```sh
npm run data -- backup ./data/tours.db ./data/config.json ./data/telegram.session /private/backups/trips-2026-12-14
npm run data -- restore /private/backups/trips-2026-12-14 /private/recovery/trips-restored
```

The backup uses SQLite's online backup API to capture committed WAL data and verifies the copied database with `integrity_check`. Keep the source DB and its sidecars together. A live DB snapshot is supported. Stop the watcher for a coordinated DB/config/session bundle, or ensure config and session stay unchanged across the backup. Bundle creation requires all three files. The destination must be absent. The tool rejects SQLite path aliases and filenames the database driver would trim. It validates the staged config against an offline equivalent of the runtime schema and decodes the session through GramJS before installing the bundle. Session decoding checks the stored shape and key length. Authorization with Telegram is a separate startup check. An interruption may leave a hidden staging directory or empty reservation. Use only completed bundles from successful runs.

Restore stages the bundle into a new directory and checks SQLite integrity again. Stop the app before switching the mount or data paths to the restored files. Preserve the old data directory as a rollback point, including its DB sidecars. Check session paths in the recovered JSON and set ownership for UID/GID 1000 before startup. Verify effective ACLs on the restored directory, config, session, DB and SQLite sidecars before putting them into service. Apply the same checks to the destination mount and its parents. Keep DB and config/session backups encrypted, limit access to operators and retain them according to your recovery window. Periodically restore a retained bundle into an isolated directory and check it against recovery expectations before pruning older copies. Keep environment credentials in their existing secret store.

## Image publication and deployment

On `main`, the release workflow runs the offline tests and Docker smoke before tagging and pushing the tested image as both the commit SHA and `latest`. A manual run from another ref skips publication. Coolify receives a deployment only after publication and only when `COOLIFY_DEPLOY_ENABLED` is exactly lowercase `true`. An unset value, `false`, case variants and surrounding whitespace all leave the Coolify API step skipped. Leave the switch disabled until the runtime health integration passes. Keep the image command and healthcheck defaults in Coolify and provision the private bind mount before activation.

Both image stages use the same pinned, multi-platform Node base digest. The npm lock pins npm tarballs. The Debian build packages, GitHub Actions version tags and any native prebuild fetched by dependency installation can still vary. The release promotes the exact image tested by its smoke fixture.

## Dependency audit

Compare the lockfile against advisory data. `npm audit --offline` only has locally available evidence. Its empty result alone cannot support a clean bill of health. The lockfile updates in this change stay within existing declared ranges for the affected dependencies. The `tsx` update brings in a fixed esbuild version through its own dependency range. The TypeScript ESLint update picks up its own compatible minimatch 11 range. A fresh registry audit on 2026-12-14 found zero known advisories in the resulting lockfile. No dependency overrides or broad audit auto-fix were used.
# Built-in Cohere route

The bootstrap uses the runtime bridge in `src/llm/cohere.ts`. Both purposes default to local processing. The bridge reads a supplied settings record through `readCohereRouteConfig`. Legacy LLM clients, generic G registrations and the dry comparison command keep their existing behavior. The built-in bridge requires no executable model registry.

| Setting | Effect |
| --- | --- |
| `OPENROUTER_COHERE_API_KEY` | Dedicated OpenRouter credit key. |
| `TRIP_COHERE_LEDGER_PATH` | Stable private WAL ledger path. Defaults to `cohere-ledger.db` alongside `SQLITE_PATH`. |
| `TRIP_COHERE_A=1` | Opt in to analyzing policy-approved public offer windows. |
| `TRIP_COHERE_F=1` | Opt in to interpreting canonical, locally allowlisted search cues. |
| `TRIP_COHERE_ACCOUNT_ATTESTED=1` | Attest that the operator has configured the dedicated OpenRouter credit key and account as described below. |
| `TRIP_COHERE_DAILY_USD`, `TRIP_COHERE_MONTHLY_USD` | Required positive decimal USD limits shared by the two purposes in the supplied WAL ledger. |
| `TRIP_COHERE_DAILY_ATTEMPTS`, `TRIP_COHERE_MONTHLY_ATTEMPTS` | Required positive integer attempt limits shared by both purposes. |

The integration supplies the key, ledger path and trusted purpose hooks. For A, validate the revision against the configured public-source allowlist and approve the exact masked window and the provider envelope supplied by Stage 1. Preserve the existing masking and evidence offsets. For F, use the exact exported `SearchIntentSchema` and `isCanonicalSearchIntentInput`. Keep raw Telegram text, identifiers, traveler data and URLs outside the provider request. Review the locally validated F draft with the user before saving it.

Pass own data fields for the reservation and its provenance. The bridge freezes a copy of that data before calling the approval hook, preserves the original Zod schema and signal identities, and refuses issuance if the serialized schema changes during authorization.

Pass native Node abort signals with their standard methods and properties at enrollment. The adapter follows cancellation through a private Node signal. Shadowing the caller signal's public abort state or suppressing delivery of its abort event cannot revive a cancelled ticket. This guarantee assumes trusted Node intrinsics, route policy, and transport code, and that the caller's abort operation runs to completion.

```ts
const route = await createBuiltInCohereRoute<Stage1ReservationRequest>({
  config: readCohereRouteConfig(settings),
  apiKey: dedicatedCreditKey,
  dbPath: llmLedgerPath,
  approveA: request => publicOfferPolicy(request.revision, request.input, request.schema),
  F: { schema: SearchIntentSchema, validateInput: isCanonicalSearchIntentInput },
});
if (route.status === 'ready') {
  const stage1Model = { llm: route.llm, reserve: route.reserve };
  const botLlm = { provider: route.llm, reserve: route.reserve };
  // Pass each port to its own integration and register route.close for shutdown.
}
```

`CohereReservationRequest` describes the bridge fields. The A integration can extend it with revision and call index. Use the exact same purpose, input string, Zod schema instance and token limits for reservation and generation. The wire schema uses Cohere's JSON subset. The bridge decodes nullable stand-ins for optional fields and the original Zod schema enforces numeric and array bounds locally. A reservation authorizes one operation and the runtime allows one transport attempt. A disabled factory result includes a local reason such as missing opt-in, missing key or policy, unavailable or ineligible catalog, stale metadata, or a ledger or billing halt. Use deterministic local parsing or clarification when initialization is disabled, `reserve` returns `null`, or generation fails. `getRoutingStatus()` reads local state. Catalog freshness expires within five minutes of observation. Reacquire both documents with a new factory instance and close the old handle on replacement. A stale or closed handle cannot dispatch a new call. [Cohere JSON schema constraints](https://docs.cohere.com/v2/docs/structured-outputs)

| Purpose | Local payload cap | Total output cap | One-attempt maximum held by the ledger |
| --- | ---: | ---: | ---: |
| A | 4,096 | 1,024 tokens | $0.039936 |
| F | 512 | 384 tokens | $0.038976 |

The local input check uses the UTF-8 byte length of the approved payload as a conservative admission proxy. It excludes the system instruction, schema and transport framing. The ledger holds against the documented 128,000-token billable prompt ceiling, plus the requested total output cap, at $0.30 and $1.50 per million tokens respectively. The endpoint context window is 192,000. Confirmed provider usage settles the hold separately and can exceed the local payload count. The app's atomic USD and attempt counters cap admissions against that worst-case debit. The route depends on OpenRouter and the upstream endpoint to enforce the billing and output limits. Ambiguous usage preserves the hold. Unexpected billed features, usage beyond the envelope or reported routing drift halt the ledger. The route uses no app response cache, including for F.

Use a dedicated OpenRouter credits-only key with key-level spend limits. Configure ZDR only with Safety Retention disabled, disable input/output logging and data-use opt-ins, and disable BYOK and presets or guardrail routing overrides that modify the request. The bridge checks only public catalog evidence and relies on the operator's separate account attestation. It pins `cohere/command-a-plus` to `cohere/fp8` and expects upstream `command-a-plus-05-2026`. The request denies data collection, requires strict structured outputs and ZDR, disables fallback and reasoning, and sends no tools, plugins, sessions or application metadata. The public selector is an OpenRouter route pin. Upstream version and endpoint identity can be reconciled only to the extent the catalog and reply expose them. ZDR still permits in-flight processing and the endpoint advertises implicit caching. The validated price envelope permits discounted cache reads and excludes separate cache-write charges and add-ons. [OpenRouter endpoint catalog](https://openrouter.ai/api/v1/models/cohere/command-a-plus/endpoints) · [ZDR catalog](https://openrouter.ai/api/v1/endpoints/zdr) · [OpenRouter ZDR and Safety Retention policy](https://openrouter.ai/docs/guides/features/zdr) · [Reasoning controls](https://openrouter.ai/docs/guides/best-practices/reasoning-tokens)

Successful completion replies must identify the pinned model. The adapter checks any reported upstream version, selected endpoint or service tier and halts on contradictory routing or server-tool usage. Missing optional routing metadata supplies no evidence of the effective upstream route or tier. Before enabling production traffic, obtain separate authorization for synthetic live acceptance with the dedicated account. Confirm account eligibility, the effective standard tier and available route/version evidence, credit-only usage reporting, total output limits with reasoning disabled, and strict schema quality for both purposes. Offline tests use fake transports and synthetic catalog snapshots. [OpenRouter Chat Completions response](https://openrouter.ai/docs/api/api-reference/chat/create-a-chat-completion)
