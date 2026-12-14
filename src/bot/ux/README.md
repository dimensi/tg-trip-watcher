# Bot UX integration

Import the default `registerBotUx(host, ports)` to mount the real grammY composer.
Call the returned `open(ctx)` from a host-owned menu entry point that receives a
private message. Use `createBotUx(ports)` when the host needs to mount
`ux.composer` itself. The module leaves command names and registration to the
host.

- `BotUxPorts<Projection>` supplies owner and configured chat getters, paginated
  profile and source readers, offer projection readers and renderer, comparison,
  match explanations and diagnostics. All reads and writes receive the
  authorized `BotUxActor`. Offer references identify the exact displayed version.
- `mutate(actor, mutation, requestId)` applies an explicitly confirmed update.
  The adapter checks the actor's access and revisions inside the same atomic
  operation, deduplicates the request ID and returns `applied`, `conflict` or
  `rejected`. A null profile revision means create. A manual link carries
  the original URL as a reference and must be stored without retrieving the page.
  For an `offer-disposition`, resolve the supplied exact version ID and verify
  the current actionable version in the same C transaction as the preference
  and deduplication write. Return `conflict` for a stale version. The UX ID must
  never be substituted with the current head or a logical offer ID.
- Supply `previewManualImport(actor, text)` from a read-only local adapter.
  Return `{ fields: [{ label, value }], gaps: [description] }` using locally
  extracted facts and uncertainty. This port runs before confirmation, accepts
  listing text or a media caption and does not fetch URLs, call paid parsers or
  write to storage. Link-only input bypasses the port and can be saved as a
  reference after the owner sees guidance about supplying the listing text.
- Pass the same live UX instance to the outbound notifier. It can send its own
  rendered card with `ux.buildOfferKeyboard(actor, versionId)` as grammY reply
  markup. For notifier commit `87a4001`, pass an `OfferKeyboardBuilder` as shown
  below. `buildOfferActionCallbacks` returns the stable keys `open`,
  `favorite`, `details` (match explanation), `compare` and `dismiss`, or an empty
  map for an unauthorized actor or invalid reference. Each card in a digest
  receives its own action group. Both notifier and menu actions resolve the same
  exact version through the injected port. The exported `buildBotUxCallbackData`,
  `parseBotUxCallbackData` and `buildBotUxKeyboard` encode or decode opaque
  process-local tokens. Use the instance builder to issue registered offer tokens.
- The owner can hold one active edit or confirmation workflow. Screens and
  replies expire after 20 minutes. An outbound keyboard expires after 48 hours
  and all sibling actions on a keyboard expire when one is used. Token storage
  is bounded and resets on restart. Owners can reopen offers from their lists.
- The optional LLM port pairs a `reserve(request)` hook with a
  `StructuredLlm` provider. `SearchIntentSchema` and
  `isCanonicalSearchIntentInput` identify the exact output schema and
  approved compact input. Reservation and generation share the same purpose,
  input, schema, signal and caps of 512 input and 384 output tokens. Natural
  language uses only normalized travel cues at this boundary. Party details
  remain local. The resulting profile still goes through the usual draft,
  Stage 1 validation and confirmation flow. The local interpretation controls
  every cue's tier. Dates and other unsupported details must be set in the editor.

In the integrated host, use the captured recipient and the notifier's plain-text
projection. `readOfferProjection` and `listOfferProjections` below are host
adapters that load `OfferCardInput` objects from the read ports.

```ts
const offerPorts: OfferCards<OfferCardInput> = {
  get: readOfferProjection, // actor + exact version ID
  list: listOfferProjections,
  compare: compareExactVersions,
  explain: explainExactVersion,
  render: (input) => projectOfferCard(input),
};
// Mount the UX with offerPorts, then pass this function to createTelegramClaimTransport.
const keyboardForRecipient: NonNullable<TelegramClaimTransportOptions['keyboardForRecipient']> =
  ({ chatId }) => ({ versionId }) => {
    const ownerUserId = uxPorts.authorization.ownerUserId();
    if (ownerUserId === null) return {};
    return ux.buildOfferActionCallbacks({ ownerUserId, chatId: Number(chatId) }, versionId);
  };
```

Use `projectOfferCard` from the notifier presentation module for menu cards. Its
plain text can be sent directly by grammY. The formatted card and digest HTML
from the notifier are for its delivery transport.

Run the UX tests with `npx --no-install tsx --test src/bot/ux/index.test.ts`. They
exercise grammY update dispatch with a mocked Telegram API and injected local
ports. Run the full offline suite with `BOT_TOKEN=offline-test-token npm test`.
