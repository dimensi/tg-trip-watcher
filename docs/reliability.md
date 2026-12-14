# Travel intelligence service reliability

## Entry points

`src/services/travelPipeline.ts` exports `TravelPipeline` and
`createTravelPipeline(deps: TravelPipelineDependencies, options?: TravelPipelineOptions): TravelPipeline`.
It imports domain contracts and local policy code. The current application continues to
use `new TourService(db, notifier)` and `processMessage(message): Promise<void>`.

| Method | Contract |
| --- | --- |
| `start(): void` | Enable admission and claims. Integration owns the tick timer. |
| `tick(): Promise<void>` | Claim up to free capacity in each lane. Concurrent ticks share the same local capacity. |
| `drain(timeoutMs?): Promise<boolean>` | Wait for the current active snapshot. Pending durable rows can remain. |
| `stop(timeoutMs?): Promise<boolean>` | Close admission immediately. Wait for the active snapshot and abort unfinished calls at the deadline. |
| `acceptMessage(message: RawSourceMessage): void` | Validate and atomically admit inbox + parser-version job. |
| `acceptStructured(message: RawSourceMessage, result: ParseResult): void` | Check an injected synchronous source authorization and the reserved `structured:<version>` namespace, validate evidence and atomically admit inbox + committed result + projection job. |
| `changeProfile(ownerId, change: ProfileChange): boolean` | Apply a revision-guarded native profile create, update or delete. |
| `bindRecipient(ownerId, chatId): void` | Record the binding and let eligible unbound intents enter the delivery queue. |
| `resumeBudget(): number` | Release parked jobs after the budget authority restores spend capacity. |
| `queries` | Owner-scoped `listOffers`, `getOffer`, `priceHistory`, `setPreference`, and `listProfiles`. |
| `health()` | Lifecycle, active work, outstanding and detached provider calls, reason categories and aggregate queue counts. |

F derives the owner scope from an authenticated session. Supply profile filters, query
limits and opaque cursors through the query port. F can use current version IDs, logical
IDs, CandidateRefs and contributing source links on cards and owner-authorized deep
links. History pages eligible matched versions and their attributed observations under the owner and optional current profile revision. Legacy profile
seeding remains a storage operation. Evaluator inputs carry tagged native profiles or
the original legacy TourFilters plus off/instant policy.

## Production bridge

Use a single clock authority for the pipeline and SQLite. Start intake only after opening
and migrating SQLite and instantiating the A, B, D, F and G wrappers. Keep network calls
outside SQLite transactions. Stop intake and the tick timer before shutting down the
pipeline. A stop deadline leaves durable leases recoverable. Keep the store available
until any active synchronous settlement has completed. The provider deadline settles
tracked work as a timeout independently of the remote promise. A call that ignores
abort keeps its provider slot until it returns, while other lanes keep ticking.
`drain()` waits for tracked work and `health().detachedCalls` reports promises that
outlived it. Late adapter results are discarded. Provider wrappers should honor
cancellation and enforce their own network deadline.

- **A and G**. Inject `RevisionParser.parse(message, { signal }): Promise<ParseResponse>`.
  A maps provider outcomes to a result, budget rejection, quota/timeout/provider retry,
  or invalid/terminal failure. G owns actual budget reservations and spend limits.
  Route authorized pre-mapped source facts through `acceptStructured` or the equivalent
  structured SQLite transaction. Source history pages use the Telegram source adapter
  and storage cursor transaction, with the same parser revision/version key as live
  intake. The installed text parser version filters parse claims only. Publication
  claims consume committed results from all namespaces after restart. The first authorized structured commit owns that source revision. Later commits with other structured versions remain auditable, and repeated writes to a committed version must agree. SQLite records the explicitly deployed text version on runtime open and hands unfinished non-structured work to it in the same transaction. Handoff preserves budget parking and existing retry or lease deadlines. A stale live or history sink routes new admissions to the active parser in the capture transaction, including the page cursor update. A still-live old claimant can commit audit evidence under its own namespace. Only the active text parser or authorized structured result can publish current appearances.
- **B and D**. Inject pure `OfferIntelligence.evaluate(input): Evaluation`. The input
  contains the latest stored profile revision/generation, current persisted version
  and current/previous price observations. Use B for hard constraints, estimate and
  score, and D's exact `detected` / `below-threshold` verdict for the current
  profile's threshold. Keep D's display percentage as a string for rendering.
  The service schedules delivery only
  for an eligible result. Profile changes and new observations enqueue evaluations
  from stored offers, so those executions bypass A.
- **SQLite admission and parse**. Map `admit` to `ingest` or `ingestStructured` and
  `rawObservations` to `listRawObservations`. Map the work lease to `claimJob`.
  Adapt timestamps and durations to the store's clock/options and select the installed
  parser version for parse claims. Use `finishParse`, `retryJob`, `parkJob`, `resumeBudget` and `failJob`.
  Forward the one-based charged parse attempt so budget parking can return its charge. Preserve
  retry-after on retry. Apply the same fencing to parse, projection and evaluation.
- **SQLite projection and scoring**. Build projection work from `getProjectionSnapshot`
  with the committed parse, complete known post revision set, persisted evidence
  captures and snapshot fence. Bridge current and superseded offers to `finishPublish` using
  `{ offer, strongKey, syndicationKey, observations }`. The strong key is the raw
  shared `strongCrossSourceKey` tuple. SQLite owns canonical material/version IDs and
  alias reconciliation. Superseded offers contribute history only. Re-read the persisted IDs before evaluating or creating any
  deep link. Persist partial/reconciliation dispositions and avoid representing
  ambiguous or unavailable data as a successful empty result. Use the evaluation snapshot fence, current versions and profile revision guards, then
  `finishEvaluation` with the match/score and intent in one transaction. Forward
  priority and the epoch-millisecond digest window. Convert available time to ISO.
- **F and delivery**. Inject `DeliveryTransport.send({ recipient, payload, signal, timeoutMs }): Promise<DeliveryResponse>`.
  The payload handed to F is a frozen copy. Map a valid Bot API message ID and receipt
  time to a receipt. Classify a rejected request separately from a request whose
  acceptance is unknown. Use `claimDeliveryBatch` and `settleDeliveryBatch` for
  grouped delivery, including retry or terminal settlement of the whole group. Recheck
  current profile, version, dismiss state and quiet policy at claim. Reserve global
  and recipient rate capacity atomically with the claim and persist a fenced 429
  deadline with settlement. Convert raw receipts for display only after successful
  settlement. SQLite owns the per-item delivery cap. Exclude exhausted rows first
  and apply the cap individually when settling a retry, including a mixed-attempt
  digest. Service retry caps apply to parse, projection and evaluation work.
- **G and queries**. Adapt SQLite health to `QueueHealth` and feed count/duration
  hooks to G. Stable labels contain no request text, post/owner IDs, chat IDs or DOB.
  Bridge profile CRUD through `saveProfile` and `deleteProfile`. Forward binding
  and preferences. Authorize detail, history, and preference changes under the
  authenticated owner/profile scope and before pagination. Return the visible
  offer together with verified appearance links, and scope history observations
  and cursors to the same access boundary.

The isolated C runtime exports `openSQLiteTravelRuntime(path, deps, options)`,
`sqliteTravelStore(storage)` and `sqliteTelegramSourceSink(storage, parserVersion)`
from `src/services/sqliteTravelRuntime.ts`. The factory gives callers the pipeline,
its service port, the SQLite handle and the Telegram sink. Supply the sink to
`TelegramSourceRunner` from `src/telegram/index.ts` alongside an authenticated
client. The application owns runner reload and stop, tick scheduling, provider
clients, profile authentication and final SQLite close. Telegram live and history
use the same storage parser namespace. Already-committed projection can drain
across parser namespaces so authorized structured input progresses independently.

The draft was assembled on Stage 1 `1ce0ab8a71aef88651c8d8510485ab51cc9487fc`.
Each package was cherry-picked separately.

| Package | Pinned input | Runtime cherry-pick |
| --- | --- | --- |
| C-storage | `827cd24f81e629cfedfc38082e6117c9addc00ed` | `c1640875215bd16431b53ba4b82b586f6514c6ea` |
| C-services | `d883994aa04f89dee53903112f34f7acdd4090d7` | `fe7e7eeeba0993bf1bc4fce1ccc98cf5e0fbb6ec` |
| C-Telegram | `b1897229b4a45f9a512a8ed4749f984cc816be0c` | `0d8cb2c6ae162ea00f27dc648817133b6f6bfea3` |

The assembled draft was `0a216d75900fd049b4ff4e4514a77522dbfb1fbc`.
The runtime removed provisional storage commit `59aa932c1134397725100b6a95238ef339f77bb5`
with `df979775bad1b24d4e7fc4605dabe56589c8e2c5` before applying the package deltas.

| Package | Original delta in source order | Runtime cherry-pick |
| --- | --- | --- |
| Storage | `c335503febf70bbb0b35e05d82d554f28d0387c8` | `4fd96521aba7474180bad30d76adda9d0d9131b9` |
| Services | `35540b7ce1daf7c4166b91ac3f193c355c2dfc24` | `56ea84935cacfb241ac8b23cc607b0e695a15251` |
| Services | `a074e39154b0a91efb86a4355e9978d9f18dbb25` | `7d984341fd2d59edf28f45390f189413ada71d2e` |
| Telegram | `b772180f38dbf7c133774a9278ebc1bc43390a07` | `8ec0ff23a12623b175c783879d11547146cb4dcf` |
| Telegram | `39960ddcd4eca26f0590e7833f1e17f40dbe7fd0` | `170226a8cae31b18858916b30a89b934fbefd411` |
| Storage | `e3868360e6ac427fe1a4580a9b756e5a76c7d843` | `4b3aef0d7e98462dc97a30300825f9f80856a39c` |
| Storage | `aeb6c8dce7c9eabf940ced6dfc668508b1e11ee0` | `3b1c876db9b1b9e2988f8122cd3594d1cd4c1a81` |
| Storage | `57f2074b6d06e0a9c3f4095c6b27ad5ecdb81273` | `8af70093c9077fa2d228e11de555adff79852a9e` |
| Telegram | `1b368855fc447b72e596473292536f2b005b308b` | `f5917c15f7ebd26daea89b867eeb77b98ac1453d` |
| Telegram | `03ffcfe8cd5897cc4d10740f45e8f01986197a8c` | `ed0b517fed1a45aa5dd70856f80b9c63cd2b06a0` |
| Telegram | `23043563ccfa0edfc04d51919e139426d4d96547` | `7bf8d267c904c2953487a485af4673089a4b9246` |
| Telegram | `b710738e92a05e3f54b0afa91fc1ff985d5fa25a` | `18b8210a2bb3d70a5c358b954847072d71b2dc27` |

The final standalone review pins are service `a074e39154b0a91efb86a4355e9978d9f18dbb25`,
storage `57f2074b6d06e0a9c3f4095c6b27ad5ecdb81273` and Telegram
`b710738e92a05e3f54b0afa91fc1ff985d5fa25a`. Their package reviews cleared
those pins. The final combined runtime commit has its own independent review.

The factory validates the composed options before opening SQLite. The common
default is five attempts with a supported range of 1–100. Work uses charged
attempts and refunds a budget park. Delivery uses the same cap per item, including
lease expiry and batch retry, and counts actual delivery leases. A supplied
storage cap must equal the pipeline cap. The runtime accepts up to 250 cards per
digest and limits individual leases and configured rate intervals to 24 hours.
The pipeline lease must exceed both provider deadlines. The optional storage
lease sets the Telegram history checkpoint default. Claim, settlement and
admission share a clock between the pipeline and SQLite.

The runtime separates cached quiet deferrals from retry holds. Changing a
participant, preference or appearance invalidates affected quiet deferrals.
A future digest can contribute quiet hours while a due urgent schedule wins.
The runtime may defer a due card for up to 250 ms from creation of a fresh
first-attempt evaluation for the same version and recipient. Retries, disabled
or off profiles and dismissed offers do not extend that window. Provider replies
after timeout or lease expiry cannot record a receipt. Batch receipt and 429
settlement validates the entire lease set and retains any prior uncertainty.

Evaluation uses the profile revision and offer generation plus a snapshot fence
over observation candidates, committed facts and source heads. The owner-wide
profile generation is informational. Publication commits each verified
CandidateRef association in the same transaction as its observation and
appearance. One economic capture keeps its observation ID across same-price
parser activation and structured takeover. Current evaluation selects the association
of an active appearance. Historical associations and any migrated duplicate IDs
remain auditable, with only the canonical observation included in economic
history. Backfill links older appearances only when their verified capture keys
agree. The storage resolvers `resolveObservationCandidate` and
`resolveVariantCandidate` provide a lookup-only `storageRef` for archived
CandidateRefs. The runtime returns that lookup reference alongside the original
observation and parse identity. Economic IDs and serialized provenance stay
stable when a parser label is archived.

For the latest active observation by capture time and ID, SQLite filters
earlier captures by source order and incompatible currency, basis, period and
flight direction before taking 250 comparator candidates. It also supplies up
to 250 unfiltered observations through the reference instant, including
incompatible simultaneous prices, with source heads and snapshot-scoped parse,
CandidateRef, version and raw capture facts. D retains responsibility for
verifying claims and chronology. Runtime scheduling treats a missing reference,
truncation, incompatible simultaneous evidence, unresolved source heads or
unverified captures as incomparable for urgency. The normal instant, digest
or off policy still applies. This build has no override for an incomplete
comparison.

F supplies caller identity. SQLite applies owner and optional profile predicates
before ranking or paging. Current matched versions supply the representative and
active links. Historical eligibility under a current profile revision grants
access to those eligible versions. Preferences require current eligibility in
the specified scope, including toggling a dismissed offer back to visible.
G receives aggregate parse exhaustion, invalid-output quarantine, partial parse
and projection, evaluation and projection errors and source reconciliation,
without raw inputs or provider exception text.

Legacy seeding keeps original TourFilters. Supply the optional pure
`readLegacyTour(input)` dependency to resolve immutable original ParsedTour
values from trusted captured provenance. B receives these as
`legacySource.status === "original"`, or receives `needs-evidence` when the
literal input is unavailable. The bridge does not derive legacy city strings,
prices, party or age from canonical travel terms. Legacy off is preserved.

## Parse, identity and revision policy

Raw admission happens even with zero active profiles. Admission deduplicates parse
work per source revision and parser version. Commit preserves successful empty
results and valid partial evidence. A candidate with invalid source evidence is
dropped from a mixed result and the parse is marked partial. Fully invalid source
evidence and malformed parser responses get an explicit quarantine disposition.
Valid evidence without a usable date or trip type remains in the committed parse and
projects as partial. Projection verifies reference identity, persisted spans, links,
and album membership. Ambiguous post order calls for source reconciliation. A late
older revision does not become current.

The strong logical key requires observed normalized trip facts and a positive
decision from an injected `verifyCanonicalIdentity`. The verifier independently
resolves the attributed source captures against a trusted canonical registry, checks
the proposed tuple including the actual eligibility condition, and rejects
uncertain, missing, or contradictory claims. The default uses source identity.
Anchorless results
remain scoped to their committed candidate. Material identity uses original quote
semantics including adjustments and excludes observation time, spelling of decimal
trailing zeros, field/link provenance, offer order and scoring FX. Genuine quote
changes produce a new version and append attributed observations. SQLite keeps
alternate appearances and observed links alongside each version.

Recipient syndication uses a separate key over exact source payload (text, caption,
structured facts, entities and captured action links), candidate evidence, observed
quote basis and material terms. Only URLs approved by an injected
`verifyTransportPermalink` as belonging to the captured post are excluded from the
fingerprint. All verified links stay with appearances. Keep deduplication scoped
to the bound recipient and persist it with intent and receipt state.

## Scheduling, retries and restart

Off contributes no notification. An eligible, D-confirmed comparable drop that
meets the profile threshold takes urgent priority. Coalescing chooses urgent, then
instant, then digest, with earliest availability within a priority. Check every
participating active profile's quiet policy when claiming. Use local IANA time zones,
including overnight quiet and DST. Digest gaps move forward to the first valid
minute and folds use the first occurrence of the configured time. Group digests by
recipient and scheduled window; a quiet delay preserves that window identity.
If the union of quiet hours leaves no opening in the next 24 hours, recheck on the
following day. Bind a recipient once per item and recheck eligible waiting items
when a binding is created. Missing chat cannot produce a send or receipt.

Backoff is exponential with bounded jitter and a retry-after floor. Budget refusal
parks work until explicit resume, so raw messages survive without repeated spend
attempts. Retry exhaustion or terminal failures go to the dead-letter state. Inspect
aggregate pending age, retry, parked, partial, reconciliation, dead and unknown
counts through health. Inspect affected records only through an authorized operations
surface. Resume budget rows only after capacity has been restored. Review terminal
delivery rows and any unknown acceptance before an authorized replay.

A committed result is reused across profiles and restarts. A crash after the parser
provider receives a request and before parse commit can run the provider again when
the lease expires. Likewise a crash or timeout after Telegram accepts a send can
lose the receipt. Preserve unknown acceptance across attempts and treat recovery as
at-least-once. A later Telegram receipt confirms that send and leaves any prior
ambiguity observable. The database rejects late or consumed lease tokens. On
restart, pending jobs, expired leases and intents committed before a process crash
become recoverable without admitting the source again.

## Offline verification

The locked local dependencies were used with dummy credentials. With those
dependencies available under `node_modules`, run the following.

```sh
export DOTENV_CONFIG_PATH=/dev/null TELEGRAM_API_ID=1 TELEGRAM_API_HASH=dummy
export BOT_TOKEN=123:dummy OPENROUTER_API_KEY=dummy
npm run typecheck
npm run lint
./node_modules/.bin/tsx --test src/services/sqliteTravelRuntime.test.ts src/storage/storage.test.ts src/telegram/source.test.ts
npm test
```

Verification used Node 22.23.3 and the existing ABI-compatible dependency tree with the same lockfile. Provider calls in acceptance
tests are injected fixtures. SQLite databases use temporary directories. These
tests exercise local enqueue and receipt storage, including fake provider message
IDs. Actual Telegram delivery and production app composition remain future work.
Typecheck, lint and diff checks passed. The four focused suites passed 150
tests, and all 17 name-selected numbered cases passed. The full suite passed
251 tests with the live parser test skipped. All six independent deadline probes
passed, including quiet claims written by the archived standalone v6 store and
rollback into an expired target lease under quota and budget.

| Astra scenario | Test file and name | SQLite evidence |
| --- | --- | --- |
| 8 | `sqliteTravelRuntime.test.ts` · 8 inbox before profiles, one parse across profiles and one coalesced send after restart | Persisted inbox before profiles, one parser call, two match links on one receipt. Replay survives reopen. |
| 9 | `sqliteTravelRuntime.test.ts` · 9 comparable channels merge evidence, weak syndication only deduplicates a recipient and unchanged fare | Canonical fixture retains two links and observations. Exact weak copies stay separate offers with one alert per recipient. A fare change alerts each bound recipient. |
| 10, 11 | `sqliteTravelRuntime.test.ts` · 10 observed price history and 11 edited head retain alternate support and reject stale replay | Stored quotes and versions survive edits. Injected comparable result makes the drop urgent and an incomparable result stays scheduled for digest. A stale revision adds history without moving the head. A second source keeps the old version active until its own edit removes support. |
| 12 | `source.test.ts` · 12 SQLite runner restart retries an aborted sparse page, fences a stopped RPC and reports lost PTS | Trigger abort leaves the pinned cursor intact. Reopen resumes sparse pages with live overlap. Stop fences a late RPC. Real-shape difference recovers an old-ID edit and persists a bounded TooLong repair, with a persisted gap indicator that is reported again after a fresh runner starts. |
| 13 | `sqliteTravelRuntime.test.ts` · 13 rate-limited send stays queued across reopen and stale lease cannot settle | 429 stores rejection with no receipt, retry-after and a global deadline. A different recipient waits too. Expired sender is fenced, and the next send records the provider ID while retaining ambiguity. |
| 14 | `sqliteTravelRuntime.test.ts` · 14 SQLite abort rolls back outbox and match after publication, then reopen delivers once | Publication and durable evaluation intent precede a trigger abort in the match/outbox transaction. Reopen recovers one match and one delivery without parsing again. |
| 15 | `sqliteTravelRuntime.test.ts` · 15 parse claimant exits without settlement, durable raw reclaims and fences its old token | A subprocess exits at parser entry after the durable claim. The reopened runtime waits for expiry, reclaims raw and commits one result. |
| 16 | `sqliteTravelRuntime.test.ts` · 16 typed provider outage remains delayed while authorized structured ingest bypasses it | Retry and safe health reason survive the delay. A distinct structured namespace publishes while the provider is unavailable. |
| 17 | `sqliteTravelRuntime.test.ts` · 17 denied budget parks raw without provider work or a retry loop, explicit resume recovers | Park survives restart, repeated refusals refund charged attempts and restored capacity permits the first paid call. |
| 19 | `sqliteTravelRuntime.test.ts` · 19 profile CAS fences a prior evaluator, refreshes saved offers and supports owner queries | CAS revision fences old work and stale matches, with a fresh evaluation and valid delivery from stored offers. Tests detail/history visibility, favorite, dismiss, recent and best. |
| 21 | `storage.test.ts` · migrates <shape> and retains surviving AUTOINCREMENT high-water | Real fresh, old, current and stranded/restart shapes exercise old DB methods, notification foreign keys, both sequences, two existing offer indices with a valid third and duplicate replay, and runtime inbox compatibility. Existing failure and concurrent migration fixtures remain. |
| Delivery and queries | `sqliteTravelRuntime.test.ts` · unbound urgent coalescing honors a later digest profile’s quiet hours and batches digest cards after reopen | Waiting intent survives reopen and binding. Quiet policy from the later-window profile defers urgent delivery. Two cards share a digest receipt after restart. Owner-bound cursor advances across tied matches. |

The re-review regressions exercise same-price text and structured authority with
an association insert abort, backfill from the earlier schema 4 layout with a
duplicate legacy observation, and pending work handoff across two SQLite handles
with a live old history lease. The comparison fixtures check a truncated
source-order predecessor and two incompatible captures at the same instant.
Neither case raises a fixture verdict to urgent.

A three-version parser rollout verifies that the current job supplies the
quota, in-flight lease and budget state. Obsolete parser rows serve only as a
fallback for raw inputs without live authority or a committed parse. During
rollback, the handoff replaces an expired target lease with the inherited state,
clears its token and expiry, and retains the attempt counters. A live target
lease retains its original fence. During
single-deadline upgrades, a confirmed quiet opening becomes an invalidatable
quiet hold. Persisted retry times and rate limits remain in force. Unknown
acceptance and unrecognized deadlines keep their conservative floors.

TooLong repair recovers available
snapshots within the configured lookback. The persisted coverage warning carries
forward after repair and restart because older or intermediate revisions may
remain unavailable. Telegram persists an intake marker through checkpoint
promotion and clears it on durable shutdown. Scenario 12 exercises the final
runner and sink with real SQLite and fake GramJS TL responses. Runtime restart
and delivery tests use fake provider IDs.
Production B/D mapping and exact comparison, A/G spend authority, F authentication
and actual Telegram I/O remain application composition work. Databases from
earlier draft builds that used an unreserved structured parser label have no
durable authority marker for that label. Those committed rows retain history.

Runtime schema 7 validates the complete table layout for standalone schemas
4–6 and for the two provisional runtime layouts before applying DDL. Draft v4
from `441e204158b5bb4c870f5f29d5aa32a71ec8378d` contains parser authority
and quiet tables. Draft v5 from `ed1cf4c08ff1e763a5e4774ecaee9c86d6e18760`
also contains observation associations and duplicate aliases. Both use the
standalone v3 core. Migration runs the ordered storage repairs before creating
any missing runtime tables and normalizing verified capture keys. It preserves
original observation IDs, parser authority, existing quiet holds, retry and rate
deadlines and surviving receipt fences. Version 2 receipt provenance and any
unbound or uncertain legacy delivery follow the standalone quarantine rules.
No migration infers a recipient binding from unauthenticated evidence.
Tests use real predecessor SQLite layouts and an actual trigger abort to verify
DDL and data rollback. Partial and malformed runtime markers fail closed.
