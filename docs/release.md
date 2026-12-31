# Travel intelligence release

The release includes Telegram offer discovery, family-profile matching,
source-grounded quotes, a durable SQLite notification queue, and owner-only
[trip reports](reports.md). Reports provide price history, departure and airport
views, offer cards, and optional daily and weekly summaries. PNG reports use
the same saved evidence as their text fallback. The sample view is bounded and
does not represent the whole market.

## Optional whole-post parsing

Use **Каналы мониторинга** in the bot or Mini App to manage subscriptions.
The initial list comes from `telegram.channels`. Owner additions, disabled
channels and removals are persisted in SQLite and take precedence over the
configuration after restarts. `/channels`, `/addchannel` and `/rmchannel` use
the same catalog. Adding a channel does not authorize sending it to OpenAI.

Set `TRIP_OPENAI_WHOLE_POST=1`, provide a dedicated `OPENAI_API_KEY`, and set
`TRIP_OPENAI_PUBLIC_CHANNELS` to a comma-separated list of public Telegram
usernames without `@`. Each source needs a matching active channel lease.
With the flag unset or at `0`, the existing parser remains active. Other channels
continue using the configured parser. When there are no enabled searches, approved
Telegram channels still ingest and parse locally without paid whole-post requests.
Manual previews and the parse CLI remain available. Exact matches require explicit
evidence of the requested stay area. TEZ checks the provider's hotel location
before selecting prices; unverified districts or unsupported mandatory wishes
cannot qualify. Older searches retain their existing structured criteria.

The parser submits one publication to `gpt-6-luna` with URLs replaced by local
IDs. It disables request storage and SDK retries. The durable queue handles
retries. Local validation ties fields and booking links to their sources and
preserves the advertised pricing unit. Family totals require applicable pricing
evidence, and child pricing appears only when the source supports it.

With AI enabled, Telegram and Mini App send search descriptions and previous
criteria (not stored traveler records) to the model. Each turn proposes a draft;
only confirmation saves it. Approved channel posts are shortlisted locally by
literal aliases for **either** end of an enabled route. A departure city alone
can trigger extraction, as can a resort without an origin. Aliases are never
executed as patterns and cannot themselves satisfy a required route. The model
assigns roles; the parser verifies the cited source text, and an unambiguous
tagged departure field can supply a missing origin. The evaluation worker checks each surviving variant against
mandatory and preferred wishes, using only the masked variant and route evidence.
Decisions are cached by source revision, variant, criteria, prompt and model.
Changing only notification settings
reuses cached decisions. `TRIP_OPENAI_MODEL` selects the priced model; the default
is `gpt-6-luna`. Jobs parked by the OpenAI cap resume on the next Moscow day.

For Telegram packages and hotels, **Потенциальные варианты** also allows a
confirmed resort with an unknown district. Cards flag the missing district.
An explicitly different district or a missing mandatory wish still disqualifies
the offer. A transfer, nearby beach or hotel name alone is not lodging evidence.
For a named hotel in a confirmed resort, Luna can check the district using one
web search. Only the property name and geography are supplied, not the ad,
booking link or traveler details. The bot does not open agency links.

Only posts from the last 24 hours can initiate a lookup. The limit is five
attempts per Moscow day within the shared budget. `/costs` includes `hotel`
at $0.01 per search plus tokens. Results with a cited location are cached for
30 days; unresolved results for a day and failures for ten minutes. If web
search is unavailable or capped, the district stays unconfirmed.

## Verification and limitations

Offline tests cover parsing, delivery retries, reports, source price units and
family notifications. Docker fixtures cover production startup and durable
restart. A separate authorized replay used 18 redacted publications. Cached
projection retained 25 sourced prices, 23 destinations, 24 start dates,
12 end dates and 21 booking links. The giveaway produced no offers. Some
advertised variants and links were omitted, and unsupported amounts and
locations were withheld. Private corpora, credentials and cached replies are
outside the repository.

See [deployment.md](deployment.md) for SHA-only publication and startup checks.

## OpenAI usage

`/costs` shows today, yesterday and the current month in Moscow time. The daily
private summary is due at 09:00 Moscow time and covers the previous calendar
day. It uses the local SQLite ledger and makes no OpenAI request. An attempt
without confirmed token usage stays visible separately and does not contribute
a guessed cost to reports. Reports break down operations and models, using the
standard model rates recorded at the time of each attempt; historical entries
retain their original GPT-4o mini pricing.
Other providers and requests made before accounting began are outside this report.

`TRIP_OPENAI_DAILY_USD` sets the shared Moscow-calendar-day budget (default
`0.50`). Each request atomically reserves its estimated maximum before calling
OpenAI. Confirmed usage replaces the reservation; missing usage, including a
failed or interrupted request, retains it for that day. Reservations survive
restarts, and a new Moscow day starts a fresh budget. This is a local safeguard,
not a provider billing limit: other clients and usage before tracking are not
included, and estimates depend on the request and published rates.

For new whole-post calls the private ledger stores `post_job` (an opaque random
job ID), `post_try` (the claim number, including earlier local claims),
`post_build` (the release SHA), and `post_detail`. The detail is either the
accepted/rejected counts, dropped-field count and a histogram of rejection
codes, or a fixed decoder issue code. A missing detail is not a valid decode.
No text, excerpts, raw errors, responses, or Telegram identifiers are added.
Existing entries are not backfilled.

For a read-only audit, join `openai_attempts.post_job` to
`tours.db:parse_job_traces.trace`, then `parse_job_traces.job` to `jobs.id`.
The job's payload links to its saved parse and projection. The job state is
the latest state, not a retry log. Rejected candidates (including duplicates)
are not a count of real offers or missed alerts; check projection, matching
and delivery separately.

[OpenAI pricing](https://developers.openai.com/api/docs/pricing)
