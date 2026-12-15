# Family pricing

Import the pure Stage 1 API from `src/pricing`.

```ts
estimateFamilyPrice(operand: FamilyPricingOperand, policy?: PricingPolicy): FamilyEstimate
getExactFamilyTotal(estimate: FamilyEstimate): Money | undefined
ageIntervalAt(age: SearchProfile['travelers'][number]['age'], at: string): AgeInterval | undefined
```

`FamilyPricingOperandSchema`, `PricingTripSchema` and `PricingAllocationSchema` validate the corresponding inputs. The operand is the integration boundary for pricing a single proposed booking. It is suitable for C to assemble from exact attributed candidates and independently verified booking facts. The estimator consumes an ordinary domain `SearchProfile` and returns an ordinary `FamilyEstimate`, which B can consume directly. Budget consumers can use `getExactFamilyTotal` to accept only confirmed and calculated prices. Retain the operand's `inputs` alongside an unknown estimate for original quote display. Its source amounts, basis, range bounds and evidence remain available even when calculation cannot proceed.

## Booking and occupancy

Supply normalized trip facts, a list of exact parse snapshots, and one allocation per simultaneous booking unit. Reference the corresponding source by `quoteIndex`. Include just the candidate snapshots used by those allocations. Keep departure and return separate from check-in and checkout. A round trip needs both flight dates, a one-way fare has no return, and a stay needs both lodging dates. For a package, the lodging dates must fit the flight dates. Carry known candidate route, itinerary and date facts into the normalized trip. A known source term that conflicts with the booking blocks pricing. Common stops, baggage, hotel stars, transfer and board or extras terms must agree wherever the normalized booking or an input supplies them.

Assign every profile traveler exactly once. For flight-only pricing supply empty allocation rooms. For lodging assign each profile room once, with its original guests together in the same allocation. All rooms must be at one property, and each room carries its provider room and occupancy IDs. Supply provider capacity limits per room or verified applicability for that exact room assignment. An allocation with several independently priced rooms can use a proven repeatable room rate. Separate allocations can use distinct room prices if the provider confirms that they can be booked together. The domain uses a single base per allocation, so a booking that requires multiple base fares for the same indivisible room may need a provider party quote to yield an exact result.

The integration layer must resolve and verify evidence IDs before constructing the operand. IDs are attestations supplied by that trusted caller, and the estimator checks their presence and consistency with the quote and allocation. In particular:

- `jointAvailabilityEvidenceId` covers availability of all booking units together for the exact dates, quantities and offer terms. `bookingUnitId` identifies a distinct unit of inventory. `quoteScopeId` identifies the economic scope of the quote across alternate sources or parse snapshots.
- `applicabilityEvidenceId` binds the exact cited quote to the assigned travelers, pricing roles, applicable flight direction, stay, room terms and all applicable units of the quoted period. For a per-night amount it covers every charged night.
- `ageCategories` supplies one provider category per traveler at each applicable checkpoint. A years rule uses inclusive endpoints. A verified rule attests that the provider priced the traveler for that checkpoint. Age is evaluated on the calendar date of each checkpoint, including return and checkout. A birthday takes effect that day. For Feb 29 births on Feb 28 in non-leap years, years rules must cover both common conventions. An age reported with an as-of date represents all consistent birth dates. A years rule must cover the full resulting age interval, and an interval that permits an unborn traveler on the travel date leaves pricing unresolved. Report changes of fare category across the same trip in the checkpoint evidence.
- `baseRepeatabilityEvidenceId` verifies the repeated use of a room or pair unit, or reuse of the same quote across separate booking units. Reused quote scopes, references and original locators require repeatability for every use. Selected supplements need their own repeatability evidence for repeated use, including pair or room quantities above one.
- `supplements` records explicit application or decline of a named fee under the same quote. An apply decision for a required fee confirms liability for that allocation, including a fixed group fee when the base price covers only part of the party. An optional fee needs an evidenced decision to support an exact booking total.
- `supplementScopes?: { id: string; billingScopeId: string; evidenceId: string }[]` attaches an authenticated liability identity to a quote-local supplement ID. Give C's verified identity evidence for any material aliases, including included, uncertain, and undecided entries. Each supplement can have at most one scope entry. The optional legacy `billingScopeId` on a selection still works, and the two declarations must agree when both are present.

Pricing connects base quotes and all quoted supplements through exact price locators, candidate-local references and verified billing scope IDs before selecting amounts or converting currency. C must supply the common scope when differently located fee observations refer to the same liability. A scope shared by the base and any fee observation, or other evidence that connects the two roles, makes the booking price unknown. To support the two roles independently, provide evidence of distinct charges with independent price locators and no contradictory identity linkage.

For a reusable tariff, supply a common `repeatabilityEvidenceId` covering the observed terms and all distinct booking units. A shared locator can identify that tariff even when the units have separate liabilities. To apply the tariff on one unit and decline it on another, authenticate distinct billing scopes and record each decision. A common billing scope identifies one liability, including where its aliases carry different decisions. Ambiguous charge groups contribute nothing to a lower bound, and an unresolved group blocks exact pricing. An independently observed included fee adds nothing. Repeated room or pair quantities within an allocation use their own repeatability evidence.

C is responsible for resolving original locators against committed source data and authenticating the supplied evidence. Pricing performs no provider lookup, booking, source retrieval, or automatic room search.

## Quote arithmetic and outcomes

Each allocation uses one original observed quote. Its basis, period, direction, eligibility and any explicit party counts must have observed evidence. Each charged supplement gets its own source amount, currency and quantity, with observed fee status, basis and period. A group base requires observed quoted party counts. A specified-party base requires an exact party match. An adult or child amount is multiplied only by its matching count, a pair by complete verified pairs, and a room by applicable booked rooms. When a base covers adults only in a mixed allocation, the shared schema allows a lower bound. An exact result with separate adult and child fares is possible when those travelers can use independent allocations, such as flight-only bookings.

Observed included fees add no charge even when their amounts are unknown. Missing fee coverage, undecided optional fees, uncertain fee status and unknown required amounts prevent exact totals. Positive lower bounds include only supported amounts and omit optional fees. A from or range quote contributes its observed minimum. The original maximum remains accessible in the source quote. A zero total requires exact applicable observed zero charges and complete fee coverage.

The injected policy can verify a named condition for the exact allocation. The verifier receives a detached snapshot of its request, and accepted FX provenance is captured separately from the policy’s rate record. For FX, prepare a synchronous `rateFor` lookup from E's accepted rate snapshot. It receives source currency, target currency and the explicit `rateDate` as `asOf`. Each conversion preserves provenance and validates the currency direction, positive decimal rate, positive nominal and effective date no later than the requested date. The rate means quote-currency units per nominal units of base currency. Multiply by the rate and divide by the nominal. Same-currency amounts bypass FX. The result uses exact rational arithmetic and a decimal total only if the sum terminates. Rate sourcing, freshness and authorization belong to the injected policy. Pricing performs no live I/O, inferred inverse, triangulation or rounding.

A directly observed exact party price with complete fee coverage and no scaling or conversion is `confirmed`. A sum supported by exact applicable base amounts and selected charges is `calculated`. A `lower-bound` establishes a minimum for the proposed allocations and remains unsuitable as proof that a hard budget is met. An `unknown` result describes why the evidence failed to establish a price. These are price outcomes for the supplied booking evidence. They do not reserve inventory or replace B's other profile matching rules.

## Acceptance scenarios

| Scenario | Family pricing behavior |
| --- | --- |
| 4 | Phuket matches a Thailand destination criterion. This is B’s destination matching remit. |
| 5 | A quote for two cannot stand in for a family's price. An exact family total requires independently evidenced coverage of every family member. |
| 6 | Unknown child pricing leaves the family price unresolved or at a supported minimum. The child amount can be zero when the applicable quote explicitly establishes it. |
| 7 | Evaluate two adults plus one child and four adults plus one child independently, each with its own compatible occupancy, age evidence and quote coverage. |
| 10 | An observed offer price drop retains the prior price in history. This is the history pipeline’s remit. |
| 25 | Missing dates, availability, occupancy, fee or fare eligibility information cannot produce a confirmed booking price. |

For example, an observed USD 100 per adult fare contributes USD 200 for two applicable adults. A separately verified USD 30 required group fee raises that minimum to USD 230 if child pricing remains unresolved. For a mixed-currency booking, display the original base and fee currencies and apply a valid dated rate to each component that needs conversion.

## Production family pricing

The bot keeps the full household and ceiling in each native profile. For a 2+1 household, assign two adults and the child to the requested family room. For a 4+1 household, a common assignment is 2 adults in one room and 2 adults plus the child in another. Enter the ceiling for **everyone** in each profile. For example, a 220,000 RUB total fits the 2+1 example cap of 240,000 RUB. A separately verified EUR 3,000 total for the 4+1 allocation converts to 300,000 RUB at an accepted 100 RUB/EUR rate and fits an example cap of 350,000 RUB. These examples use synthetic terms and rates.

### Automatic indicative monitoring

With **Варианты с неясной ценой** enabled on a native profile, the host can show and notify on current offers from its approved Telegram sources when the other hard criteria pass. It reads the Stage 1 price and its committed SQLite capture. A supported per-adult, pair or room price is a reference. For example, `98 000 ₽ за двоих взрослых` can be relevant to both example families. An attached whole-party quote such as `98 000 ₽ за группу из 2 взрослых и 1 ребёнка за весь период` is relevant to that composition. The counts and period describe the supplier's price unit. Strict evidence establishes applicability and any household minimum that can rule out a budget.

Supplier statements about the quoted tariff, audience, rooms, inventory and booking window can block a notification. The automatic path recognizes a bounded set of statements on single-offer posts. A condition such as payment with a named card remains unresolved without proof that it applies. A calendar deadline such as `Бронь до 20 декабря.` uses the original publication year and an exclusive cutoff at 00:00 UTC unless an explicit UTC time is supplied. New observations of the same revision cannot extend that deadline. Unclear sale dates and unsupported price scopes stay unresolved. For example, the current parser does not bind a bare `за 2 взрослых и 1 ребёнка` to the amount.

Indicative alerts retain the original amount and scope, identify unresolved child charges or fees when relevant, and ask the owner to verify accommodation and availability. They follow the saved instant, digest or off schedule and use durable delivery receipts. Two profiles can match the same version in one notification. Disabling the switch suppresses pending and future indicative alerts, including for profiles without a budget. Independently eligible ordinary and strict offers follow the saved hard criteria and schedule. Save the profile to apply the switch. Telegram monitoring requires no `TRIP_FAMILY_PRICE_EVIDENCE` or operator preparation.

### Strict budget verification

The production host resolves the exact current SQLite variant before calling the calculator. The committed quote supplies the original amount, currency, basis, dates and period. A reviewed public-source record can establish unconditional applicability, the exact party of a group quote, complete included charges, or an explicit flight direction. The calculator uses these fields as a separate review overlay on that candidate. The original parse, offer version, price observation and attribution remain the audit inputs. Separate room prices, conditional fares, repeated units and newly itemized charges require other evidence and are outside this production review path.

### Review an existing public quote

Run the data CLI against the local SQLite database. It opens SQLite read-only, including on a running service with its WAL present. For disconnected review use a consistent snapshot.

```sh
npm run data -- quote-audit /app/data/tours.db recent
npm run data -- quote-audit /app/data/tours.db <version-id> /private/family-reviews.json
```

The first command returns at most 12 current Telegram variants. The second validates selected entries against up to eight active variants of the chosen version and the 64 latest observations of each revision. Output includes the candidate digest, price, normalized basis and original quote offsets. Public aliases, raw post text, household IDs, capture peer IDs and birth dates stay out of output. The audit reports `committed-structure-only` validation. It checks locators, the supplier's complete statements, effective expiry and overlapping reviews using the same structural rules as production. `resolved` leaves local live alias corroboration to the running service. Overlapping applicable reviews of the same candidate and party report `conflict` even if one alias currently conflicts in the running service. Household suitability, age at trip checkpoints and the budget are evaluated separately for each private profile.

Inspect the permitted public supplier post and exact captured revision in your controlled source. Compare the visible quote to the redacted original. Each UTF-16 half-open span in a review uses the exact same captured message revision, text or caption field and single supplier block as the quoted amount. Resolve the entire review to one candidate with one original price locator. Keep sibling offers, separate capture revisions and unsupported price terms unresolved. The review schema requires:

- `candidateDigest` from the audit command and `publicPost` as the verified `https://t.me/<public-username>/<message-id>` permalink. The operator explicitly attests the public alias and canonical channel binding for the captured revision. The service checks the capture's canonical channel permalink and message ID. An already-applied public lease also corroborates the alias when available. The pricing review makes no lookup or model request and grants no A permissions.
- `reviewedAt` and `quote.validUntil` as ISO timestamps. Use the supplier quote's applicable end time, with an upper bound of 72 hours from the relied-on capture and review. Copy the audit's `quoteLocator` into `quote.original`. Other locators have the same `{kind:"text",field,span:{start,end}}` shape and can omit `revision`. The candidate digest binds these relative offsets to the exact committed attribution. A supplied revision, if present, must agree. Spans for individual proofs cover the entire corresponding statement. Validity ends at the earliest of the manifest deadline, a supported explicit supplier cutoff and 00:00 UTC at the start of the earliest itinerary date in the header. The cutoff is exclusive. The date-only header supplies neither a reliable timezone nor a departure time. A recent capture cannot renew a trip past that cutoff.
- `quote.applicability` points to an explicit unrestricted tariff statement. For a group quote, `quote.party` contains `{value:{adults,children},evidence}` for that precise price. Set `quote.allChargesIncluded` only when the cited supplier clause establishes complete coverage and all charges for the reviewed selection are included. Otherwise omit it. Add `quote.direction` with `{value,evidence}` only when a cited direction is explicit and consistent with the committed itinerary.
- `household` holds exact public tariff counts and an `evidence` locator for that scope. `inventory` points to explicit joint availability. `adultAge` and, if applicable, `childAge` hold published inclusive `min` and `max` with their own `evidence` locators. Each range must apply across the full trip. Use exact numeric adult and child counts with explicit adult-only wording for a room with no children, and explicit numeric age ranges such as `2–11`. For multiple rooms, the inventory statement must explicitly cover their joint availability.
- `rooms` lists jointly covered rooms with public `propertyId`, `roomId`, `occupancyId`, optional `mealPlanId`, `adults`, `children` and `evidence` for each. This review path currently supports one or two jointly priced rooms in a round-trip package. `quoteScopeId` identifies the same public tariff across room evidence for the combined price.

Run the audit with the prepared manifest. Set validated JSON as `TRIP_FAMILY_PRICE_EVIDENCE` and restart. Treat expired, missing, conflicting or unsupported evidence as unresolved. Multiple active reviews for the same candidate and party block that result until the overlap is resolved. To revoke a review, remove its row and restart. SQLite reevaluates versions with changed review evidence. Current browse, comparison, actions and delivery fence estimates at expiry and when a known applied public alias points to a different peer. The running service resolves only its already-applied local mapping. When no mapping is available, the operator's explicit public assertion remains the boundary. Historical estimates retain the quoted values and their FX date, and previous receipts still deduplicate replays. Keep all personal fields, booking URLs and credentials out of the manifest.

### Supported statement form

The verifier recognizes a narrow Russian round-trip package block in one populated Telegram text or caption field of at most 1,600 UTF-16 code units. The first line follows the exact header below, with a one-word Cyrillic destination, ISO dates, the ₽ or € sign, and one exact whole-stay group or per-adult price. The remaining lines must be recognized complete statements for one or two jointly priced rooms. Blank lines within the block, footers, URL lines, multiple options, exceptions and unsupported wording leave the quote unresolved. A Telegram strike entity overlapping any statement in that field also leaves the entire quote unresolved, including when the struck statement concerns included charges. The runtime uses the captured UTF-16 entity ranges.

This representative synthetic 2+1 quote shows the supported clauses.

```text
Тур: Египет; вылет 2027-02-01; обратно 2027-02-08; туда-обратно; заезд 2027-02-01; выезд 2027-02-08; 220 000 ₽ за группу за весь период
Группа из 2 взрослых и 1 ребёнка.
Семейный номер для 2 взрослых и 1 ребёнка.
Номер доступен по этому тарифу.
Тариф общедоступен и применим к указанному размещению.
Допустимый возраст взрослых 18–99 лет на протяжении поездки.
Допустимый возраст детей 2–11 лет на протяжении поездки.
Цена включает все сборы. Дополнительных платежей в рамках предложения нет.
Предложение действует до 14.12.2026 21:15 UTC.
```

A combined two-room price uses both room statements, including `Второй номер для 2 взрослых без детей.`, and `Оба номера доступны вместе по этому тарифу.`. A per-adult price stated as `за взрослого за весь период` can support an applicable minimum when child pricing remains unknown. Omitting fee proof can preserve that minimum only after the affirmative inventory, household, applicability, dates and amount scope have passed. `Сборы уточняйте.` is the supported uncertainty statement.

For a reviewed quote, an applicable minimum within the ceiling can also appear in current browse and comparison with the profile switch enabled. A minimum above the ceiling rules the quote out. Current views check the freshness of the FX rate behind a saved result. Comparison shows the reviewed household and room counts, source scope and conversion date when available. Checkout and booking require separate current supplier evidence. [TEZ consent and scope](sources-runtime.md#scheduled-tez-searches)
