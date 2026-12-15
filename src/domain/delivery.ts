import { z } from 'zod';
import { id, instant } from './common';
import { OfferMatchRefSchema } from './matching';

const recipient = z.strictObject({
  // Canonical Telegram chat ID captured when the delivery is enqueued.
  chatId: z.string().regex(/^-?[1-9]\d*$/),
});
export const OutboxItemSchema = z.strictObject({
  id,
  recipient,
  semanticOfferVersionId: id,
  matches: z.array(OfferMatchRefSchema).min(1),
  availableAt: instant,
}).refine(({ semanticOfferVersionId, matches }) =>
  matches.every(({ versionId }) => versionId === semanticOfferVersionId)
  && new Set(matches.map(({ matchId }) => matchId)).size === matches.length,
'Match references must be distinct and point to the delivered version');
export type OutboxItem = z.infer<typeof OutboxItemSchema>;

export function deliveryDedupKey(item: OutboxItem): string {
  return JSON.stringify(['telegram', item.recipient.chatId, item.semanticOfferVersionId]);
}

export const DeliveryLeaseSchema = z.strictObject({
  itemId: id,
  token: id,
  expiresAt: instant,
});
export type DeliveryLease = z.infer<typeof DeliveryLeaseSchema>;

/** Compare against the persisted current lease at write time, inside the transaction. */
export function canWriteDelivery(
  current: DeliveryLease | null, claim: Pick<DeliveryLease, 'itemId' | 'token'>, now: string,
): boolean {
  return current !== null && current.itemId === claim.itemId && current.token === claim.token
    && instant.safeParse(now).success && Date.parse(now) < Date.parse(current.expiresAt);
}

export const DeliveryOutcomeSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('receipt'), messageId: z.string().regex(/^[1-9]\d*$/), receivedAt: instant }),
  z.strictObject({ status: z.literal('retry'), reason: id, availableAt: instant,
    acceptance: z.enum(['rejected', 'unknown']) }),
  z.strictObject({ status: z.literal('terminal'), reason: id,
    acceptance: z.enum(['rejected', 'unknown']) }),
]);
export type DeliveryOutcome = z.infer<typeof DeliveryOutcomeSchema>;
