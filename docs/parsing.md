# Stage 1 text parsing

Import the offline-first boundary from `src/parser/stage1.ts`. Callers that already initialize the legacy parser can also import it from `src/parser/index.ts`.

~~~ts
parseStage1(message: RawSourceMessage, options?: Stage1Options): Promise<ParseResult>
stage1TextMessage(text: string, postedAt: string): RawSourceMessage

type Stage1Options = {
  signal?: AbortSignal;
  model?: {
    llm: StructuredLlm;
    reserve(request: Stage1ReservationRequest): Promise<string | null>;
  };
};
~~~

Pass the original text, caption, source revision, publication timestamp and UTF-16 entities supplied by the source adapter. The manual helper uses a synthetic post identity for CLI input and fixtures. The parser validates input against the domain schema and returns a domain-valid result tagged with `STAGE1_PARSER_VERSION`. Malformed input throws a schema error. The `parseTours`, `parseTour` and `parseTourWithTrace` entry points remain available for historical parser consumers and manual parsing.

## Scope and evidence

`stage1-text-v28` recognizes a short Russian commercial announcement followed by the first decisive heading after a period or exclamation mark. It starts the offer at the original heading, keeping links, dates and prices within their source scope. Questions, unsupported introductions and enclosed quotations do not trigger this rule. Explicit example, archive, internal-template and following-line directive context is masked through the referenced paragraph, including blank lines before its content. This includes declarations after a genuine pipe, even when an inline live marker resets the preceding context. An archive closure notice is neutral before an active listing, including after a live marker. It cannot end a declared example. The same bounded lead normalization applies after each recognized marker before checking the remaining text for policy declarations. Outside a declared sample, the source mask removes the recognized marker spans and a standalone decorative em dash after a live marker when followed by another policy marker or a price continuation outside an explicit shared-variant section. Shared-variant price bullets retain independent scope until a blank line or a portfolio heading. Price operators and link label text remain available at their original offsets. Pipes inside an opaque URI or a valid link entity label carry no policy meaning. Link labels remain available for fact extraction and original evidence. A pipe-separated route is treated as a separate ticket when its bounded flight details establish a base fare. Wrapped fares and nonstop qualifiers are supported. Taxes and baggage charges do not establish a separate ticket.

Price basis attaches to the selected local amount and its contiguous qualifiers. Notes such as `цену для ребёнка уточняйте` and `для ребёнка стоимость отдельно` leave child pricing unresolved while preserving an observed quote for two adults. Competing attached bases joined by `или`, `либо` or a slash and unclear party composition leave the basis unresolved. This includes alternatives across a line break or an attached price period. Model spans that stop before an attached alternative are rejected.

The version change applies to new text parses and unfinished work eligible for handoff. Activation does not bulk-backfill completed observations. A later admission of the same revision may enqueue a parse under the new active version. The separate `stage1IntroSmoke` fixtures preserve the synthetic smoke inputs and observed baseline. Exact live response offsets were unavailable. The regression exercises local recovery with zero model reservations and does not establish live fallback accuracy.

- A typed heading, bullet, route line, known destination-and-nights heading or compact separator can begin a variant. Date-only flight and stay labels stay with the current variant. Itinerary routes and property or stay components stay with an explicit package unless the listing advertises a separate ticket or room. Routes require a route position and two resolved city or airport endpoints. The parser recognizes bullets and spaced list dashes before classifying component and price headings while preserving original offsets. Wrapped inclusion, party and price details stay with their offer. Positive inclusion of the flight makes a supported flight heading part of the package itinerary. Inclusion of luggage, a hotel or a transfer does not qualify the ticket. The same flight intervals control offer splitting and prevent included ticket charges from supplying the package base price. An inclusion statement stays with the nearest heading it qualifies, including through its ticket price label or a wrapped amount. A negated statement preserves an independently advertised flight. When an included flight cannot be attached safely, the parser omits that fragment and keeps the separately evidenced offers. An explicitly priced ticket can start a separate listing even when the ticket price appears shortly after its route. An unnamed cancellation status applies within its segmented listing. The parser establishes offer and status intervals before excluding any named cancellations. An inactive listing keeps its own price and links within its interval. A separate route-named status matches the final scoped endpoints across the post, including endpoints inherited from a shared header. If that route could refer to several listings, the parser withholds those matches and reports an issue. Free-cancellation policies and cancellation penalties do not withdraw an offer or supply the base fare. A route-specific cancellation heading can introduce wording on its own line or in the next nearby clause. Penalties, minimums, ranges and amount-first cancellation terms are treated as policy when the heading does not explicitly withdraw the route. Named policies and their wrapped details stay outside commercial terms. An unlabeled URL inside a named policy is left unattributed. An explicit withdrawal inside a named policy stays bound to that route, including when the assertion follows a penalty in a separate clause. Separator detection inspects at most 120 UTF-16 code units after each delimiter. Known direct-package layouts with a canonical destination and nights in the title, a labeled departure city, a date block and a supported quote can establish a package. The generic date block supplies the package start; its end stays independent of any return flight or checkout. Independently priced lines can also split variants. An explicit `Для всех вариантов:` or `Для всех предложений:` header makes type, endpoints and labeled date or duration fields available within the section. A blank line closes it. A candidate-local observation takes priority over shared facts for the same field. Equivalent canonical places and calendar dates agree even when source wording or evidence states differ. Unscoped surrounding facts and post-wide links stay unattributed.
- Country IDs use ISO 3166-1 alpha-2 and city IDs use IATA city or metro codes. An explicit airport code in a route can supply a city ID and separate airport code, as in `SVO → SAW` yielding `MOW` and `IST` plus `SVO` and `SAW`. A known city name supplies the city ID. The versioned vocabulary is finite.
- Relative dates use the calendar day written in the publication timestamp with its offset. A yearless start selects the first valid date on or after that day in the current or next calendar year. A yearless end uses its applicable start as a lower bound, inclusive for flights and exclusive for checkout. An inherited end uses the shared section’s anchor before local overrides. A conflicting override leaves the end unresolved instead of moving the same shared observation into a different year. Explicit dates retain source years. Flight and lodging dates resolve independently. A reversed pair leaves the end unresolved with both observations attached. A disagreement between stay dates and nights retains both dates with unresolved nights. Independently observed end dates survive missing starts and nights.
- Prices retain decimal amounts, currency, and exact, from or range semantics. Basis and period require wording attached to the quote. The quote model has no upper-bound kind, so an upper-bound-only amount remains unresolved. Fee and party qualifiers can invalidate a fare or simple basis within a clause or across an unambiguous adjacent clause. This includes amount-first penalties, wrapped fee amounts after list markers and party modifiers on their own list line. The same source context is checked before accepting a proposed model span, including wrapped qualifiers. Context stops at the source offer boundary. Empty clauses and bullet markers do not detach a fee from its heading. An inline flight quote explicitly included in a package does not supply the package rate. A separately priced fee can follow on the same line or a later line. The model may select the fare alone or include the separate fee. A clipped qualifier that changes the base price or occupancy still invalidates the proposal. Ambiguous currency marks, unsupported places and dates stay unresolved. Fee coverage, fare eligibility and unsupported supplement models remain unknown.
- Observed, derived, unknown and contradictory facts refer to original UTF-16 half-open spans. Text and caption are scanned separately. Parsing normalizes horizontal whitespace one code unit at a time and keeps the original characters and offsets in source evidence. Visible and hidden links attach to the scope containing their complete source coordinates. Entity targets take priority over overlapping raw URL text. Catalog, portfolio and shared-header URLs remain unattributed, including when a role follows its target or is comma-delimited. Adjacent booking and portfolio labels are checked against their own nearby visible or entity target. A validated exact visible URL entity establishes its masking boundary before fallback raw-link discovery, including next to compact separators. A label introducing the next URL cannot erase the preceding target’s trailing role. The parser emits anchorless candidates because offsets and ordering cannot establish durable listing identity.

## Model and result handling

The optional model proposes source spans. Its frozen row allowlist consists of `start` and `end`. The provider sees a strict row-object schema with required integer offsets and no extra fields. The receipt path separately validates the envelope and then each row so a malformed sibling does not invalidate good source spans. Input stores fixed instructions separately from untrusted source data in the JSON envelope. The parser masks instruction lines, URLs and contextual example, wanted and cancellation sections before sending text. It validates each row and replays the local grammar on the referenced source. Model output cannot directly assign values, links, date semantics or confidence. Malformed rows produce issues alongside retained valid rows and local candidates. The local grammar still applies to recovered spans. A proposal that clips an original URL, entity, date or quote continuation is rejected.

`reserve` receives purpose `A/parse-offer`, the exact revision, a zero-based call index, token ceilings, the abort signal, the serialized masked window and the exact provider-facing schema instance. The same purpose, input, schema and ceilings are passed unchanged to generation. Keep the input and schema at the trusted admission boundary and out of logs. Return a fresh reservation ID for each call or `null` for denial. The injected adapter implements transport and reservation enforcement. Stage 1 calls `runStructuredLlm` once per reservation and uses static issue codes for denied, invalid or unexpected output. The first budget denial stops model work for the post. Cancellation settles a reservation or generation wait even if an injected adapter never settles, while keeping candidates extracted in the local pass. Both injected methods keep their receivers and receive the caller’s signal. An uncooperative adapter can still have outstanding work after A returns; integration owns concurrency accounting for such work. A reservation issued after cancellation is left to G to release or expire.

Each original field has a 65,536 UTF-16 code-unit coverage limit. For longer fields, the local pass drops the incomplete boundary line, records the omitted range and retains prior candidates. The model covers unresolved potentially commercial scopes in text-then-caption order. It uses at most four reservations, 2,400 source bytes per window, a 160-code-unit overlap, ceilings of 4,096 input tokens and 1,024 output tokens per reservation, and up to 32 rows per window. Windows shrink before reservation when twice-serialized JSON would use more than the input ceiling minus 1,280 bytes. The allowance covers the reviewed G wrapper and its 256-byte framing margin. G still owns final admission and can deny stricter configurations. Coverage, row limits and output rejections generate issues. Overlapping proposed spans cannot add a second candidate for the same source interval. The local pass has no 20-offer ceiling.

A `success` with an empty candidate list is a completed pass with no supported offer. `partial` preserves available candidates and records issues such as contradictory values, an unexamined range or budget rejection. Retryable transport, reservation or cancellation failures produce `retryable-failure` if no candidates survived and `partial` with retry reasons if candidates survived. The caller controls retries and persistence.

## C and G handoff

Trusted integration can preflight and then bind G's reservation to the operation supplied by A. Pass the input string and schema object through directly. Do not reserialize the input, clone or mutate the schema, or swap either value between admission and generation. Wire the same G runtime's `llm` as the injected adapter.

~~~ts
const model = {
  llm: g.llm,
  async reserve({ purpose, input, schema, maxInputTokens, maxOutputTokens, signal }: Stage1ReservationRequest) {
    if (signal.aborted || !g.preflight(purpose, input, maxInputTokens, maxOutputTokens, schema)) return null;
    return g.issueReservation(purpose, maxInputTokens, maxOutputTokens, input, schema).reservationId;
  },
};
~~~

C currently verifies candidate links against the persisted raw link list and entity targets. Stage 1 can prove an inline URL from its complete original text span, but the current candidate/domain contract carries the URL string without a link locator. Before cutover, C must either retain such verified inline URLs as adapter-approved source links or validate exact inline URLs from captured raw text during projection. An unattributed raw link is never attached on its own. Entity-backed links already pass the reviewed C path.

C treats an ordinary partial parse as completed. The integration adapter should park an empty partial with `model-budget-rejected@…` as a budget denial, before marking an authoritative parse complete. A partial with local candidates retains those candidates and its budget issue. The caller decides when a fresh attempt is warranted. A does not repeat a denial. G remains responsible for admission, caching, transport, settlement and cleanup of late reservations. The strict schema is validated locally as JSON Schema. Acceptance still requires the exact verified G provider route, model, pricing and limits to admit that schema and its final serialized request. No provider-native test was performed. Integration should keep the existing resolver vocabulary aligned with the profile lane.

## Commands

~~~sh
env -i PATH="$PATH" TZ=UTC npm run --silent parse-post -- \
  --structured --posted-at 2026-12-14T22:00:00+03:00 \
  'Отель: Дубай; заезд завтра; 55 EUR за номер'

env -i PATH="$PATH" TZ=UTC DOTENV_CONFIG_PATH=/dev/null \
  TELEGRAM_API_ID=12345 TELEGRAM_API_HASH=offline-hash \
  BOT_TOKEN=offline-token OPENROUTER_API_KEY=offline-key LOG_LEVEL=silent npm test

env -i PATH="$PATH" TZ=UTC ./node_modules/.bin/tsx src/parser/fixtures/stage1Benchmark.ts
~~~

The structured CLI also reads stdin and preserves original offsets. The legacy command still accepts `--config` and its original text argument or stdin.

## Frozen benchmark

`src/parser/fixtures/stage1Corpus.ts` defines clean-room corpus v1 with 18 synthetic posts, 37 labeled offers and hard negatives. All amounts, wording, booking examples and replay responses were authored for the fixture. Hosts use `.example`. The corpus excludes scraped Telegram material and private account content. See the [Telegram content licensing terms](https://telegram.org/tos/content-licensing).

The runner archives exact baseline `921ef2bc61ecf1445704e86cf06cde8cde8ee68a` into a temporary directory and uses an in-process network stub for its OpenRouter calls. It verifies the prompt's source slice and injects the frozen response. Stage 1 uses its span stub on the same text and caption, with original entity metadata also available to Stage 1. Legacy receives the two text fields joined in source order because its API takes one string. The archive is removed after execution. No ref, worktree or provider state changes. The runner records live measurements separately from offline calls and spend. No live model was run.

Pairs use corroborating identity evidence such as a booking link plus an additional fact, place and date, or amount and place/date. Equal amount alone cannot pair. The only-type label can pair with the same trip type in the intentionally ambiguous fixture. The scorer first maximizes the number of supported one-to-one pairs, then maximizes total evidence strength. Iteration order breaks exact ties deterministically.

The scorer projects every distinct candidate URL, every known emitted term or quote component, and the attribution certainty of labeled observed prices. It counts incorrect or unsupported supplied fields on paired rows as fabricated and reports supplied fields on unmatched rows separately. Explicit unresolved markers are counted separately from supplied values and silent absences. Completeness divides correct labeled fields by all labeled fields, including missed offers. The report includes per-post counts so the 22-row cap fixture can be identified separately. Gold v1 supports the core fields and one correct URL per offer. Optional terms, multiple correct URLs and locator correctness lack positive gold labels. The scorer counts extra supplied fields, and focused regressions cover these behaviors separately. The frozen corpus and its two response replays are unchanged.

| Offline metric | Legacy 921ef2b | Stage 1 |
| --- | ---: | ---: |
| Offer precision | 29/34 (85.3%) | 37/37 (100%) |
| Offer recall | 29/37 (78.4%) | 37/37 (100%) |
| Correct labeled fields | 67/339 | 339/339 |
| Price, currency, basis and period | 29/137 | 137/137 |
| Dates and nights | 4/50 | 50/50 |
| Geographic IDs and airports | 32/47 | 47/47 |
| Fabricated fields on paired rows | 136 | 0 |
| Supplied fields on unmatched rows | 35 | 0 |
| Explicit unresolved markers | 0 | 239 |
| Model calls | 17 | 2 |
| Offline provider spend | USD 0 | USD 0 |

The frozen corpus v1 SHA-256 is `102d98aa97756c906c8e6f1dfef366df16874702cb606e25c0631bff0a0cc560`. The results measure this corpus and its synthetic response replays. They do not estimate live model quality, real channel performance or production cost. Review reproductions are colocated unit tests and do not alter corpus v1.
