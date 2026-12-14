import { createHash } from 'node:crypto';
import { RawSourceMessageSchema, type RawSourceMessage, type SourceRevision } from '../domain';

type RevisionMetadata = Omit<SourceRevision, 'contentHash'>;
type Content = Pick<RawSourceMessage, 'postedAt' | 'observedAt' | 'text' | 'caption' | 'albumId'>
  & Partial<Pick<RawSourceMessage, 'entities' | 'links'>>;
export type ManualPaste = Content & { revision: RevisionMetadata };
export type ManualPostReference = { url: string; revision: RevisionMetadata; postedAt: string; observedAt: string };
export type ApprovedPostResolver = (reference: ManualPostReference) => Promise<ManualPaste | undefined>;

export function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

const telegramHosts = new Set(['t.me', 'telegram.me', 'telegram.dog']);
const reservedTelegramPaths = new Set([
  'addemoji', 'addlist', 'addstickers', 'addstyle', 'addtheme', 'auction', 'auth', 'bg', 'boost',
  'call', 'confirmphone', 'contact', 'giftcode', 'invoice', 'iv', 'joinchat', 'login',
  'msg', 'msg_url', 'nft', 'proxy', 'setlanguage', 'share', 'socks', 'web',
]);

function telegramLink(url: URL, host: string, post?: SourceRevision['post']): string | undefined {
  const bareHost = host.replace(/^www\./, '');
  const parent = [...telegramHosts].find((domain) => bareHost === domain || host.endsWith('.' + domain));
  if (!parent) return undefined;
  const invalid = () => new Error('Unsupported Telegram post link');
  let path: string;
  try {
    path = decodeURI(url.pathname);
  } catch {
    throw invalid();
  }
  if (!telegramHosts.has(bareHost)) {
    const username = host.slice(0, -(parent.length + 1));
    if (parent !== 't.me' || !/^[a-z][a-z0-9_]+$/.test(username)
      || reservedTelegramPaths.has(username)) throw invalid();
    path = '/' + username + path;
  }
  const params = [...url.searchParams];
  // Keep the supported album selector. Other parameters can change the target.
  if (url.port || params.length > 1 || params.some(([key, value]) => key !== 'single' || value !== '')) throw invalid();
  const privatePost = /^\/c\/([1-9]\d*)(?:\/([1-9]\d*))?\/([1-9]\d*)\/?$/.exec(path);
  const publicPost = /^\/(?:s\/)?([a-z][a-z0-9_]+)(?:\/([1-9]\d*))?\/([1-9]\d*)\/?$/i.exec(path);
  const username = publicPost?.[1].toLowerCase();
  const match = privatePost ?? publicPost;
  if (!match || (!privatePost && (!username || reservedTelegramPaths.has(username)))) throw invalid();
  if (post && (post.source !== 'telegram' || match[3] !== post.messageId
    || (privatePost && post.peerId !== '-100' + privatePost[1]))) {
    throw new Error('Telegram post link does not match the supplied identity');
  }
  const handle = privatePost ? 'c/' + privatePost[1] : username;
  return 'https://t.me/' + [handle, match[2], match[3]].filter(Boolean).join('/') + (params.length ? '?single' : '');
}

function publicLink(value: string, post?: SourceRevision['post']): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Expected a public HTTP post reference');
  }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Expected a public HTTP post reference');
  }
  const telegram = telegramLink(url, url.hostname.replace(/\.$/, ''), post);
  if (telegram) return telegram;
  // Preserve post path evidence while removing query credentials and fragments.
  return url.origin + url.pathname;
}

export function dryRunManualPaste(input: ManualPaste): RawSourceMessage {
  const { revision, text, caption, albumId, postedAt, observedAt } = input;
  if (!text?.trim() && !caption?.trim() && !input.links?.length) {
    throw new Error('Manual import requires text, caption or a reference');
  }
  const entities = (input.entities ?? []).map(({ field, kind, span, url }) => ({
    field, kind, span: { start: span.start, end: span.end }, ...(url && { url: publicLink(url) }),
  })).sort((a, b) => {
    const left = JSON.stringify(a);
    const right = JSON.stringify(b);
    return left < right ? -1 : Number(left > right);
  });
  const links = [...new Set((input.links ?? []).map((link) => publicLink(link)))].sort();
  const contentHash = digest([text ?? null, caption ?? null, albumId ?? null, entities, links]);
  return RawSourceMessageSchema.parse({
    revision: { ...revision, contentHash }, postedAt, observedAt, text, caption, albumId, entities, links,
  });
}

export function dryRunManualPostLink({ url, ...metadata }: ManualPostReference): RawSourceMessage {
  return dryRunManualPaste({ ...metadata, links: [publicLink(url, metadata.revision.post)] });
}
