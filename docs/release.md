# Travel intelligence release

The release includes Telegram offer discovery, family-profile matching,
source-grounded quotes, a durable SQLite notification queue, and owner-only
[trip reports](reports.md). Reports provide price history, departure and airport
views, offer cards, and optional daily and weekly summaries. PNG reports use
the same saved evidence as their text fallback. The sample view is bounded and
does not represent the whole market.

## Optional whole-post parsing

Set `TRIP_OPENAI_WHOLE_POST=1`, provide a dedicated `OPENAI_API_KEY`, and set
`TRIP_OPENAI_PUBLIC_CHANNELS` to a comma-separated list of public Telegram
usernames without `@`. Each source needs a matching active channel lease.
With the flag unset or at `0`, the existing parser remains active. Other channels
continue using the configured parser. When there are no enabled searches, approved
Telegram channels still ingest and parse locally without paid whole-post requests.
Manual previews and the parse CLI remain available. TEZ structured imports and the CBR
FX source retain their existing behavior.

The parser submits one publication to `gpt-4o-mini` with URLs replaced by local
IDs. It disables request storage and SDK retries. The durable queue handles
retries. Local validation ties fields and booking links to their sources and
preserves the advertised pricing unit. Family totals require applicable pricing
evidence, and child pricing appears only when the source supports it.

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
a guessed cost. Amounts are estimates based on standard GPT-4o mini rates.
Other providers and requests made before accounting began are outside this report.

[OpenAI pricing](https://developers.openai.com/api/docs/pricing)
