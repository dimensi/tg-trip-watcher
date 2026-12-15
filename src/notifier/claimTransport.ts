import type { DeliveryLease, OfferMatch, OfferVersion } from '../domain';
import type { DeliveryMatchRef, UnsubmittedDelivery } from '../storage/contracts';
import {
  formatOfferCard, formatOfferClaimDigest, maxTelegramClaimCards, type OfferCardInput, type OfferKeyboardBuilder,
} from './presentation';
import { canonicalTelegramChatId, sendTelegramOnce,
  type TelegramDeliveryResponse, type TelegramRateScope, type TelegramSendMethod } from './transport';

type CapturedRecipient = { readonly chatId: string };
type OfferMatchRef = Pick<OfferMatch, 'matchId' | 'profileId' | 'versionId'>;

export type TelegramClaimCard = {
  readonly offer: OfferVersion;
  readonly matches: readonly DeliveryMatchRef[];
  readonly lease?: DeliveryLease;
  readonly priority: 'urgent' | 'instant' | 'digest';
};

/** C supplies exactly one card per lease, in lease order. The transport settles the whole payload with one result. */
export type TelegramClaimRequest = {
  readonly recipient: CapturedRecipient;
  readonly payload: { readonly kind: 'single' | 'digest'; readonly cards: readonly TelegramClaimCard[] };
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
};

type CardMetadata = Omit<OfferCardInput, 'offer' | 'matches'> & { matches: readonly OfferMatch[] };

export type TelegramClaimTransportOptions = {
  readonly send: TelegramSendMethod;
  /** An unavailable local attachment has not started Telegram I/O. */
  readonly isAvailable?: () => boolean;
  /** Recheck the current owner-bound config against this captured recipient immediately before dispatch. */
  readonly authorizeRecipient: (recipient: CapturedRecipient) => boolean;
  /** Resolve exactly the captured version and matches. Null means stale and undefined means invalid. */
  readonly hydrateCard: (card: TelegramClaimCard, recipient: CapturedRecipient, signal: AbortSignal) =>
    CardMetadata | null | undefined | Promise<CardMetadata | null | undefined>;
  /** Verify the rendered matches together at a fresh instant. False leaves all leases unsubmitted. */
  readonly confirmDeliverySubmission?: (cards: readonly { card: TelegramClaimCard; matches: readonly OfferMatch[] }[],
    recipient: CapturedRecipient) => boolean;
  readonly keyboardForRecipient?: (recipient: CapturedRecipient) => OfferKeyboardBuilder;
  /** Telegram does not declare the 429 scope. Use a global barrier unless a narrower scope is known. */
  readonly rateScope?: TelegramRateScope;
  readonly now?: () => Date;
};

export type TelegramClaimPipelineOptions = { readonly maxDigestCards: number };

export type TelegramClaimTransport = {
  send(input: TelegramClaimRequest): Promise<TelegramDeliveryResponse | UnsubmittedDelivery>;
};

function exactMatches(card: TelegramClaimCard, hydrated: readonly OfferMatch[]): boolean {
  const version = card.offer.versionId;
  const key = ({ matchId, profileId }: OfferMatchRef) => JSON.stringify([matchId, profileId]);
  const expected = new Set(card.matches.filter(match => match.versionId === version).map(key));
  return expected.size === card.matches.length && hydrated.length === expected.size
    && hydrated.every(match => match.versionId === version && expected.delete(key(match)));
}

/** The supplied limit must be the effective limit used by the host pipeline. */
export function createTelegramClaimTransport(
  options: TelegramClaimTransportOptions, pipelineOptions: TelegramClaimPipelineOptions,
): TelegramClaimTransport {
  const maxCards = pipelineOptions?.maxDigestCards;
  if (!Number.isInteger(maxCards) || maxCards < 1 || maxCards > maxTelegramClaimCards) {
    throw new RangeError(`Telegram delivery requires maxDigestCards between 1 and ${maxTelegramClaimCards}`);
  }
  const { send, isAvailable = () => true, authorizeRecipient, hydrateCard, confirmDeliverySubmission,
    keyboardForRecipient, rateScope, now = () => new Date() } = options;
  const invalid = { status: 'terminal', reason: 'invalid-request', acceptance: 'rejected' } as const;
  const unauthorized = { status: 'terminal', reason: 'unauthorized', acceptance: 'rejected' } as const;
  const preparationTimeout = { status: 'retry', reason: 'timeout', acceptance: 'rejected' } as const;
  const unsubmitted = { status: 'unsubmitted' } as const;
  return {
    async send({ recipient, payload, signal: callerSignal, timeoutMs }) {
      const chatId = canonicalTelegramChatId(recipient?.chatId);
      if (!chatId || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 0xFFFFFFFF) return invalid;
      const captured = Object.freeze({ chatId });
      const { cards, kind } = payload;
      const versions = cards.map(card => card.offer.versionId);
      if (!cards.length || cards.length > maxCards || (kind === 'single' && cards.length !== 1)
        || versions.some(id => !id.trim()) || new Set(versions).size !== cards.length) return invalid;
      if (callerSignal.aborted) return preparationTimeout;
      const signal = AbortSignal.any([callerSignal, AbortSignal.timeout(timeoutMs)]);

      let rendered: ReturnType<typeof formatOfferCard>;
      try {
        if (!isAvailable()) return unsubmitted;
        if (!authorizeRecipient(captured)) return unauthorized;
        const inputs: (OfferCardInput & CardMetadata)[] = [];
        let stale = false;
        for (const card of cards) {
          if (signal.aborted) return preparationTimeout;
          const hydration = hydrateCard(card, captured, signal);
          const metadata = hydration instanceof Promise ? await hydration : hydration;
          if (!isAvailable()) return unsubmitted;
          if (metadata === null) {
            stale = true;
            continue;
          }
          if (!metadata || !exactMatches(card, metadata.matches)) return invalid;
          inputs.push({ ...metadata, offer: card.offer });
        }
        if (signal.aborted) return preparationTimeout;
        if (!authorizeRecipient(captured)) return unauthorized;
        if (stale) return unsubmitted;
        const keyboard = keyboardForRecipient?.(captured);
        if (kind === 'single') {
          rendered = formatOfferCard(inputs[0], keyboard, now());
        } else {
          const page = formatOfferClaimDigest(inputs, keyboard);
          if (!page || page.versionIds.length !== versions.length
            || page.versionIds.some((id, index) => id !== versions[index])) return invalid;
          rendered = page.message;
        }
        if (!isAvailable()) return unsubmitted;
        if (!authorizeRecipient(captured)) return unauthorized;
        if (confirmDeliverySubmission && !confirmDeliverySubmission(
          cards.map((card, index) => ({ card, matches: inputs[index].matches })), captured,
        )) return unsubmitted;
      } catch {
        return signal.aborted ? preparationTimeout : { status: 'retry', reason: 'network', acceptance: 'rejected' };
      }
      return sendTelegramOnce(chatId, rendered, send, signal, now, rateScope);
    },
  };
}

/** Install the host with the same validated limit used to construct the transport. */
export function installTelegramClaimTransport<Options extends object, Host>(
  options: TelegramClaimTransportOptions,
  pipelineOptions: Options & Partial<TelegramClaimPipelineOptions>,
  install: (delivery: TelegramClaimTransport, pipeline: Options & TelegramClaimPipelineOptions) => Host,
): Host {
  const effective = Object.freeze({
    ...pipelineOptions,
    maxDigestCards: pipelineOptions.maxDigestCards === undefined ? maxTelegramClaimCards : pipelineOptions.maxDigestCards,
  });
  const delivery = createTelegramClaimTransport(options, effective);
  return install(delivery, effective);
}
