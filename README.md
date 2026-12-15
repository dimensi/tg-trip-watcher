# tg-trip-watcher

An owner-only Telegram bot for monitoring approved travel sources, comparing offers against saved profiles and delivering matching alerts. The production entry runs one SQLite-backed runtime for intake, parsing, matching, delivery and local readiness.

## Boot and Telegram login

1. Use Node `24.24.0`. Run `npm ci`, copy `.env.example` to `.env`, and set `BOT_TOKEN` to the BotFather API token. Set `TELEGRAM_OWNER_USER_ID` to the owner's positive numeric Telegram user ID.
2. For Telegram channel monitoring, also set `TELEGRAM_API_ID`, `TELEGRAM_API_HASH` and, on the login machine, `TELEGRAM_PHONE_NUMBER`. Run `npm run login` in a local interactive terminal. Enter the Telegram code and any 2FA password at its prompts. It writes the session at `telegram.sessionPath` from `CONFIG_PATH`, defaulting to `./data/telegram.session`. Keep the session private.
3. Run `npm run build` and `npm start`. The configured owner sends `/start` in the bot's private chat to bind a new config. The bot rejects other users and groups. If the config already contains a different `chatId`, verify the intended owner with the service stopped and set `chatId` to `null` before rebinding. A matching saved binding and session can reconnect on restart. With no session or selected channel, the owner can still use the bot's local features.

## Profiles and sources

Open `/travel` → **Профили** → **Создать профиль**. Create one profile for **2 adults + 1 child** in a family room and a separate profile for **4 adults + 1 child** with two adults in one room and two adults plus the child in a second room. Set each profile's route, travel dates, nights and **Бюджет на всех**. For example, enter `240000 RUB` and `350000 RUB` respectively if those are your actual ceilings. These are example amounts. The runtime applies the exact saved ceiling for each household.

Enable **Варианты с неясной ценой** separately on each profile to start automatic indicative monitoring of approved Telegram sources. The bot checks the other hard criteria and follows the profile's notification schedule. A price quoted for two adults, per adult or per room can be useful to both households as a reference. Alerts show the original amount and scope and say what remains to be checked. The budget and room availability stay unconfirmed. The switch defaults off and suppresses pending and future indicative alerts when disabled, even on a profile without a budget. Automatic monitoring needs no manifest, manual import or restart. A proven excess is suppressed, and strict verification of a family total uses separate reviewed supplier evidence. [Family pricing and evidence](docs/pricing.md#production-family-pricing)

Use **Источники** to manage the owner's catalog or `/addchannel` and `/rmchannel` to manage the configured Telegram channel list. Only configure channels the session can access and you have permission to monitor. A new stream searches a bounded recent window of 100 message ID positions. The runtime persists checkpoints for restarts. `/reload` reapplies source settings.

Use **Добавить объявление** in the owner's private chat. Pasted text is previewed locally and queued after confirmation. Supported `https://t.me/<username>/<message-id>` and `https://t.me/c/<channel-id>/<message-id>` links require a currently authorized session and an exact applied channel mapping. Preview performs one bounded Telegram lookup. Confirmation rechecks the active lease and the exact previewed revision before queueing it. A stale, unavailable or unsupported link cannot enter the offer queue. The runtime never fetches an arbitrary submitted URL.

Searches are managed through `/travel` or the Mini App. Startup retires the old global filter without converting it into a search; old filter commands and JSON settings no longer take effect. Existing native searches, sources, bindings, sessions and history are retained. With no enabled searches, channel intake and local parsing continue without paid OpenAI whole-post calls.

Upgrades preserve earlier tours and notification rows as history. A post sent by the direct watcher may be sent again in the initial history window because the legacy receipt lacks the identity required for deduplication. Verified receipts in the new runtime deduplicate later replays across restarts.

## Optional sources and model budget

Local parsing is the default. TEZ, CBR and both Cohere purposes are off by default. Set `TRIP_TEZ=1` and supply the required price and public provider filter IDs to enable bounded TEZ searches. Set `TRIP_CBR=1` for USD/EUR-to-RUB prefetch. TEZ covers eligible adult profiles and separately authorized single-room family configurations on supported routes. For a family search, enable **Согласие на запросы TEZ** on that profile and supply the provider-confirmed accommodation scope. TEZ currently returns indicative check-in observations. Package departure and checkout still require independent evidence. CBR supplies the dated FX benchmark used when the other pricing facts support conversion. See [.env.example](.env.example) and [source contracts](docs/sources-runtime.md).

The opt-in Cohere purposes share one durable WAL ledger and require the dedicated account attestation, key, and all four daily and monthly spend and attempt limits. Purpose A additionally requires `TRIP_PUBLIC_TELEGRAM_REVISIONS`, a JSON array of up to 100 approvals with a lowercase `username` and a `revision` object containing the `telegram.mtproto` post, exact content hash and any revision ordering fields. The runtime checks the approved revision against the current applied username-to-peer mapping, then the parser approves the exact masked request and schema. Unapproved revisions and pasted content stay local. To approve an edited public revision, list its exact content hash and the ordering fields present in its stored revision. Purpose F uses canonical local search cues. [Budget settings and behavior](docs/operations.md#built-in-cohere-route).

For example, the approval shape for an unedited post is:

```json
[{"username":"approved_trips","revision":{"post":{"source":"telegram.mtproto","peerId":"-100123","messageId":"42"},"contentHash":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"}}]
```

Use the exact stored revision from the private trip database after verifying that the post is public and approved for processing. Restart the service to apply environment changes.

## Production and recovery

Use the [Coolify runbook](docs/coolify-deployment.md) for the pinned Docker image, private data mount, owner binding and restore. Keep the config, trip database, Telegram session and optional Cohere ledger in persistent private storage. The `npm run data` bundle requires a session. For a bot-only instance without a session, the runbook describes a stopped snapshot of the data directory. Snapshot the Cohere ledger separately with the process stopped and preserve its committed WAL data.
