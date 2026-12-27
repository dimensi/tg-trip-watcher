import { Api } from 'telegram';
import { isUtf16Span, RawSourceMessageSchema, type RawSourceMessage } from '../domain/ingestion';
import { entityFreeInlineLinks } from '../domain/inlineLinks';

import { phoneEntity, telegramPayload, telegramSource } from './revisionIdentity';
export { telegramSource } from './revisionIdentity';

export function channelPeerId(id: { toString(): string }): string {
  const decimal = id.toString();
  if (!/^[1-9]\d*$/.test(decimal)) throw new Error('Invalid Telegram channel ID');
  return `-100${decimal}`;
}

export function updateMessage(update: unknown): Api.Message | undefined {
  if ((update instanceof Api.UpdateNewChannelMessage || update instanceof Api.UpdateEditChannelMessage)
    && update.message instanceof Api.Message) return update.message;
  return undefined;
}

function httpUrl(value: string): string | undefined {
  try {
    const url = new URL(value);
    if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password) return value;
  } catch {
    // Telegram URL entities can contain plain domains.
  }
  return undefined;
}

function mediaFacts(media: Api.TypeMessageMedia | undefined): RawSourceMessage['structuredFacts'] {
  if (!media || media instanceof Api.MessageMediaEmpty) return undefined;
  // Unrequested previews can appear asynchronously without a message edit.
  if (media instanceof Api.MessageMediaWebPage && !media.manual) return undefined;
  let ref: string | undefined;
  if (media instanceof Api.MessageMediaPhoto && media.photo instanceof Api.Photo) ref = `photo:${media.photo.id}`;
  if (media instanceof Api.MessageMediaDocument && media.document instanceof Api.Document) ref = `document:${media.document.id}`;
  if (media instanceof Api.MessageMediaWebPage && (media.webpage instanceof Api.WebPage
    || media.webpage instanceof Api.WebPagePending || media.webpage instanceof Api.WebPageEmpty)) {
    ref = `webpage:${media.webpage.id}`;
  }
  if (media instanceof Api.MessageMediaPoll) ref = `poll:${media.poll.id}`;
  if (media instanceof Api.MessageMediaStory && media.peer instanceof Api.PeerChannel) {
    ref = `story:${channelPeerId(media.peer.channelId)}:${media.id}`;
  }
  return ref ? { 'telegram.mediaKind': media.className, 'telegram.mediaRef': ref } : { 'telegram.mediaKind': media.className };
}

export function normalizeTelegramMessage(message: Api.Message, observedAt: string): RawSourceMessage {
  if (!(message.peerId instanceof Api.PeerChannel)) throw new Error('Expected Telegram channel message');
  const peerId = channelPeerId(message.peerId.channelId);
  if (!Number.isSafeInteger(message.id) || message.id <= 0) throw new Error('Invalid Telegram message ID');
  const messageId = String(message.id);
  const { message: body, media, groupedId } = message;
  const sourceText = typeof body === 'string' ? body : '';
  const field: 'text' | 'caption' = media && !(media instanceof Api.MessageMediaEmpty || media instanceof Api.MessageMediaWebPage)
    ? 'caption' : 'text';
  const wireEntities = (message.entities ?? []).flatMap((entity) => {
    // Telegram may auto-detect the same price as a phone in only one transport.
    // The digits themselves remain part of the text and revision identity.
    if (entity.className === phoneEntity) return [];
    const span = { start: entity.offset, end: entity.offset + entity.length };
    if (!isUtf16Span(sourceText, span)) return [];
    const url = entity instanceof Api.MessageEntityTextUrl ? httpUrl(entity.url)
      : entity instanceof Api.MessageEntityUrl ? httpUrl(sourceText.slice(span.start, span.end)) : undefined;
    const detail = entity instanceof Api.MessageEntityCustomEmoji ? entity.documentId.toString()
      : entity instanceof Api.MessageEntityMentionName ? entity.userId.toString()
        : entity instanceof Api.MessageEntityPre ? entity.language : undefined;
    return [{ field, kind: entity.className, span, url, detail }];
  });
  const structuredFacts = mediaFacts(media);
  const albumId = groupedId ? `${telegramSource}:${peerId}:${groupedId}` : undefined;
  const content = { [field]: body, structuredFacts, albumId };
  const { contentHash, entities: canonicalEntities } = telegramPayload(content, wireEntities);
  const entities = canonicalEntities.map(({ field, kind, span, url }) => ({ field, kind, span, url }));
  // Inline targets are source evidence. The transport revision hashes the Telegram payload.
  const inline = entityFreeInlineLinks(sourceText, entities).map(({ url }) => url);
  return RawSourceMessageSchema.parse({
    ...content,
    revision: {
      post: { source: telegramSource, peerId, messageId },
      contentHash,
      // PTS orders transport recovery. History delivers editDate without the edit's PTS.
      editedAt: message.editDate ? new Date(message.editDate * 1000).toISOString() : undefined,
    },
    postedAt: new Date(message.date * 1000).toISOString(),
    observedAt,
    entities,
    // The channel-ID form works for public and private channels for authorized readers.
    links: [...new Set([`https://t.me/c/${message.peerId.channelId}/${messageId}`, ...inline])],
  });
}
