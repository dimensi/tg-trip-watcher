# Offline risk budget and live extraction evaluation

Run `npm test` on the Node version in `.node-version`. The offline runner discovers `src/**/*.test.ts`, strips runtime secrets and paid flags, uses temporary SQLite/config paths and disables dotenv. CI also wraps it in `python3 scripts/no-ip.py` (Linux/libseccomp) to deny IP sockets, including loopback. Integration tests use Unix sockets or inject transport responses.

[`scripts/test-risk-matrix.json`](../scripts/test-risk-matrix.json) lists the named scenarios for each production risk. [`scripts/test-risk-check.cjs`](../scripts/test-risk-check.cjs) enforces the category limits below, checks for critical scenarios, and compares the mapping with actual Node events and Node's aggregate count. Nested and dynamically registered tests count; skips, TODOs, unregistered mappings, and unmapped executed cases fail. Checkout/build/container smoke commands are separate from `node:test`.

| Risk area | Scenario cap |
| --- | ---: |
| Authorization and private data | 6 |
| Delivery, deduplication and receipts | 19 |
| Intake, revisions and history | 13 |
| SQLite migrations and crash atomicity | 7 |
| Price basis, family totals and comparability | 23 |
| Recovery, retry, cancellation and shutdown | 12 |
| Chat/Mini App search save and matching | 10 |
| TEZ eligibility, structured evidence and bounds | 10 |
| **Total** | **100** |

Replace rather than append. Start from the observed failure and use the closest real product boundary: grammY or Mini App HTTP, admission and real SQLite, or saved match and delivery. Retire a weaker scenario in the same category and explain why the replacement covers greater risk in the PR. Do not combine unrelated cases into a loop, rename a test out of discovery or skip it to free a slot. A category budget or critical coverage change is an explicit policy change, not part of adding a regression. Mock transport only to control a boundary such as timeout, denial, privacy, schema or retry; its response does not measure model quality.

## TEZ public contract (opt-in)

Run `node --import tsx scripts/check-tez-contract.cjs --live` separately from offline tests. The probe resolves two routes by name and checks public, anonymous DBL results on future dates (normally five GETs, at most six). It does not read saved searches or send Telegram messages. `NO_DATA` means no rows to validate, not proof of coverage. Exit codes: 0 for a valid envelope including `NO_DATA`, 1 for a contract mismatch, 2 for transport/usage errors. Without `--live` no requests are made. For recurring use, coordinate the request budget with other clients sharing the IP.

## Whole-post quality: local gold labels, actual OpenAI transport

Collect only posts you are allowed to send to OpenAI. Keep the corpus and reports outside the repository; remove personal data, contacts, credentials and private identifiers. Hand-label from the original post **before** running the parser (prefer a second reviewer for ambiguous variants). Include a representative mix: single and multi-variant ads, bookable versus sold-out or editorial posts, per-person versus party quotes, ranges, rollover dates and sibling URLs. Do not copy any model response into the labels. Do not label unsupported or unstated fields as facts.

The input is a JSON array of local records. Example with invented values:

```json
[
  {
    "id": "hotel-1",
    "postedAt": "2026-12-15T12:00:00+03:00",
    "text": "Отель: Дубай\nЗаезд 23.01.2027\n310 EUR за номер\nhttps://book.example/hotel",
    "expected": [{
      "tripType": "hotel", "originId": null, "destinationId": "DXB",
      "originAirport": null, "destinationAirport": null,
      "departureDate": null, "returnDate": null, "checkInDate": "2027-01-23",
      "checkOutDate": null, "nights": null, "priceKind": "exact",
      "amount": "310", "maximum": null, "currency": "EUR", "basis": "room",
      "links": ["https://book.example/hotel"]
    }]
  },
  {
    "id": "negative-1",
    "postedAt": "2026-12-15T12:00:00+03:00",
    "caption": "Вчерашняя подборка уже распродана.",
    "expected": []
  }
]
```

Use ISO dates, canonical geography codes, decimal strings, `null` for absent scalar fields, and an empty array for absent links. An observed quote whose unit is not given has basis `"unknown"`; no quote has basis `null`. `amount` is the lower endpoint for `from`/`range`; `maximum` is for `range` only. The runner supports plain text and caption with inline links, not hidden Telegram entity URLs or album assembly.

```sh
npm run eval:whole-post -- --check /absolute/local/corpus.json 10
# Opt in only after configuring WHOLE_POST_EVAL_OPENAI_KEY in the environment.
npm run --silent eval:whole-post -- --live /absolute/local/corpus.json 10 > /absolute/local/report.jsonl
```

`--check` validates every record and the call cap without initializing transport. `--live` requires a dedicated project key and a numeric request budget; it sends at most one request per record, sequentially, with the runtime model, prompt/schema, masked URLs, validation and timeouts. It intentionally treats every corpus record as an approved post and does not apply live per-search keyword routing. There are no tool retries. Set spend limits for the dedicated key separately; a call cap is not a provider billing limit. Neither command loads `.env`, uses watcher data, nor runs in CI.

Offers are assigned one-to-one by matching link or corroborating geography/date/price. The report lists unpaired gold offers, unpaired output offers, and field-level misses, additions and disagreements on matched pairs. For ambiguous variants, inspect the per-post assignments; this is a diagnostic comparison, not a quality guarantee or a test fixture. The command exits nonzero on discrepancies or retry outcomes. No paid run is required to change the offline suite.
