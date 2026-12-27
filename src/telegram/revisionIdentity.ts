import { createHash } from 'node:crypto';
import { sourceRevisionKey, type RawSourceMessage } from '../domain/ingestion';

export const telegramSource = 'telegram.mtproto';
export const phoneEntity = 'MessageEntityPhone';

type Entity = RawSourceMessage['entities'][number] & { detail?: string };
type Content = Pick<RawSourceMessage, 'text' | 'caption' | 'structuredFacts' | 'albumId'>;

/** Preserve the exact wire field order, including when reconstructing a legacy
 * payload from SQLite (which stores object keys alphabetically). */
export function telegramPayload({ text, caption, structuredFacts, albumId }: Content, entities: Entity[]) {
  const canonical = entities.map(({ field, kind, span: { start, end }, url, detail }) =>
    ({ field, kind, span: { start, end }, url, detail })).sort((a, b) => {
    const left = JSON.stringify(a);
    const right = JSON.stringify(b);
    return left < right ? -1 : Number(left > right);
  });
  const contentHash = createHash('sha256').update(JSON.stringify([{ text, caption, structuredFacts, albumId }, canonical])).digest('hex');
  return { contentHash, entities: canonical };
}

/** Keep both raw captures, but omit an old phone-tagged revision from ordering
 * only when the exact untagged twin exists at the same edit time. Omitted
 * Telegram entity details (e.g. custom emoji IDs) must fail closed. */
export function distinctPostRevisions(messages: RawSourceMessage[]) {
  if (messages.length < 2 || messages[0].revision.post.source !== telegramSource) return messages.map(m => m.revision);
  const byKey = new Map(messages.map(m => [sourceRevisionKey(m.revision), m]));
  return messages.filter(message => {
    const { entities, revision } = message;
    if (!entities.some(e => e.kind === phoneEntity)) return true;
    if (telegramPayload(message, entities).contentHash !== revision.contentHash) return true;
    const { contentHash } = telegramPayload(message, entities.filter(e => e.kind !== phoneEntity));
    const twin = byKey.get(sourceRevisionKey({ ...revision, contentHash }));
    return !twin || twin.postedAt !== message.postedAt || twin.entities.some(e => e.kind === phoneEntity)
      || JSON.stringify(twin.links) !== JSON.stringify(message.links)
      || telegramPayload(twin, twin.entities).contentHash !== contentHash;
  }).map(m => m.revision);
}
