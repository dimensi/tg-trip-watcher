# Telegram notifier integration

C builds one card for each lease in the same order. The transport checks the payload for empty or repeated version IDs and checks that the rendered message covers every version in that order. C owns the correspondence between cards and leases. It can settle the complete claim with the single returned receipt. The compact formatter budgets 1050 visible UTF-16 units per card, retains tariff restrictions and a summary of mandatory or uncertain fees, and includes a prioritized fee detail. Further fee and profile detail is available in `formatOfferCard`. The standalone `formatOfferDigest` produces independently tracked pages for consumers that can settle each page separately.

Install the transport and C's SQLite host together before starting the pipeline.

```ts
const runtime = installTelegramClaimTransport(telegramOptions, requestedPipelineOptions,
  (delivery, effectivePipelineOptions) =>
    openSQLiteTravelRuntime(dbPath, { ...travelDependencies, delivery }, effectivePipelineOptions));
runtime.pipeline.start();
```

Pass the app's requested C options or an empty object. Installation sets `maxDigestCards` to `maxTelegramClaimCards` (3) when omitted and accepts integer overrides from 1 to 3. It validates the limit before calling the host installer and passes the same limit to C and the transport. Explicitly supplying C's effective default of 10 fails validation at startup. The lower-level `createTelegramClaimTransport` requires the effective C options at construction. A host using that entry point must pass those same options to C.

Supply a synchronous recipient check against the current owner-bound configuration, a hydrator for the captured offer and its match references, and a Telegram sender that honors the supplied abort signal. Hydrate source and booking URLs and any score for the captured version. The optional keyboard factory closes over the captured recipient and supplies a UX action map for that exact version. Use Telegram's response chat ID and positive message ID for receipt verification. A rate limit returns the Bot API delay in milliseconds and uses a global barrier by default.

Use `projectOfferCard` for the UX plain-text port. The projection provides the version ID, human-readable title and body, and a validated link when available.

Before retiring the legacy path, update the owner of `TourService` so it can continue to the next offer when the chat is unbound and mark a notification sent only after a verified receipt. Legacy `sendTour` resolves without delivery for an unbound chat to preserve processing of the remaining offers in the source post. Its existing caller still interprets that void result as sent.
