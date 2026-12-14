import { Api } from 'telegram';
import type { BotUxActor, ManualImport, ManualImportPreview } from '../bot/ux';
import { sourceRevisionKey, type RawSourceMessage } from '../domain';
import { regexParseTour } from '../parser/regexParser';
import { captureStage1InlineLinks } from './parsing';
import { dryRunManualPaste, dryRunManualPostLink } from '../sources';
import { digest } from '../sources/manual';
import type { TelegramSourceClient } from '../telegram/sourceAdapter';
import { channelPeerId, normalizeTelegramMessage } from '../telegram/sourceMessage';

type Target = { kind: 'username' | 'peer'; value: string };
export type ApprovedTelegramPostLookup = (target: Target) => {
  client: Pick<TelegramSourceClient, 'invoke' | 'floodSleepThreshold'>;
  peer: Api.InputPeerChannel;
  /** Verify the current lease, channel permission and mapping for this exact selector. */
  authorized(): boolean;
} | undefined;

type Resolution = { status: 'ready'; message: RawSourceMessage; lease?: NonNullable<ReturnType<ApprovedTelegramPostLookup>> }
  | { status: 'invalid-input' | 'reference-only' | 'lookup-unavailable' | 'unauthorized' };
type Preview = ManualImportPreview & { status: Resolution['status']; revisionKey?: string };

function parseReference(value: string, now: string) {
  const path = decodeURI(new URL(value).pathname);
  const messageId = /\/([1-9]\d*)\/?$/.exec(path)?.[1] ?? '0';
  const peer = /^\/c\/([1-9]\d*)\//.exec(path)?.[1];
  const reference = dryRunManualPostLink({
    url: value, postedAt: now, observedAt: now,
    revision: { post: { source: 'telegram', peerId: peer ? '-100' + peer : '0', messageId } },
  });
  const canonical = new URL(reference.links[0]);
  // Topic selectors need independent thread verification.
  const match = /^(?:\/c\/([1-9]\d*)|\/([a-z][a-z0-9_]+))\/([1-9]\d*)$/.exec(canonical.pathname);
  const id = Number(match?.[3]);
  if (canonical.hostname !== 't.me' || !match || !Number.isSafeInteger(id) || id > 0x7fffffff) return undefined;
  const target: Target = match[1] ? { kind: 'peer', value: '-100' + match[1] }
    : { kind: 'username', value: match[2] };
  return { target, id };
}

function preview(message: RawSourceMessage): ManualImportPreview {
  const { destination, departureCities, dateStart, nights, price } = regexParseTour(message.text ?? message.caption ?? '');
  const values = [
    ['Направление', destination], ['Город вылета', departureCities?.join(', ')],
    ['Дата', dateStart], ['Ночей', nights], ['Цена в объявлении', price],
  ] as const;
  return {
    fields: values.flatMap(([label, value]) => value === undefined || value === ''
      ? [] : [{ label, value: String(value) }]),
    gaps: values.flatMap(([label, value]) => value === undefined || value === '' ? [label] : []),
  };
}

export function createManualSources(options: {
  owner(actor: BotUxActor): boolean;
  accept(message: RawSourceMessage): void;
  approvedTelegram?: ApprovedTelegramPostLookup;
  clock(): number;
  signal: AbortSignal;
}) {
  let telegramBusy = false;
  const allowed = (actor: BotUxActor) => !options.signal.aborted && options.owner(actor);

  async function resolve(actor: BotUxActor, { kind, value }: ManualImport): Promise<Resolution> {
    if (!allowed(actor)) return { status: 'unauthorized' };
    if (!value.trim() || value.length > 3000) return { status: 'invalid-input' };
    const now = new Date(options.clock()).toISOString();
    let post: ReturnType<typeof parseReference>;
    try {
      if (kind === 'text' && !/^https?:\/\/\S+$/i.test(value.trim())) {
        return { status: 'ready', message: captureStage1InlineLinks(dryRunManualPaste({
          text: value, postedAt: now, observedAt: now,
          revision: { post: { source: 'manual', peerId: String(actor.ownerUserId),
            messageId: BigInt('0x' + digest(value)).toString() } },
        })) };
      }
      post = parseReference(value.trim(), now);
    } catch {
      return { status: 'invalid-input' };
    }
    if (!post) return { status: 'reference-only' };
    if (telegramBusy) return { status: 'lookup-unavailable' };
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abort: (() => void) | undefined;
    try {
      const lease = options.approvedTelegram?.(post.target);
      if (!lease || !allowed(actor) || !lease.authorized() || lease.client.floodSleepThreshold !== 0) {
        return { status: 'reference-only' };
      }
      const peerId = channelPeerId(lease.peer.channelId);
      if (post.target.kind === 'peer' && post.target.value !== peerId) return { status: 'reference-only' };
      const request = new Api.channels.GetMessages({
        channel: new Api.InputChannel({ channelId: lease.peer.channelId, accessHash: lease.peer.accessHash }),
        id: [new Api.InputMessageID({ id: post.id })],
      });
      telegramBusy = true;
      const deadline = new Promise<undefined>(resolve => {
        abort = () => resolve(undefined);
        options.signal.addEventListener('abort', abort, { once: true });
        timer = setTimeout(abort, 8_000);
      });
      const rpc = Promise.resolve().then(() => {
        if (!allowed(actor) || !lease.authorized()) return undefined;
        return lease.client.invoke(request);
      }).finally(() => { telegramBusy = false; });
      const result = await Promise.race([rpc, deadline]);
      if (!allowed(actor)) return { status: 'unauthorized' };
      if (!lease.authorized()) return { status: 'reference-only' };
      if (!result) return { status: 'lookup-unavailable' };
      const found = 'messages' in result && result.messages.find(message => message instanceof Api.Message &&
        message.id === post.id && message.peerId instanceof Api.PeerChannel &&
        channelPeerId(message.peerId.channelId) === peerId);
      if (!(found instanceof Api.Message) || !found.message.trim()) return { status: 'reference-only' };
      return { status: 'ready', message: normalizeTelegramMessage(found, new Date(options.clock()).toISOString()), lease };
    } catch {
      return { status: 'lookup-unavailable' };
    } finally {
      clearTimeout(timer);
      if (abort) options.signal.removeEventListener('abort', abort);
    }
  }

  function boundary(actor: BotUxActor, result: Resolution): Resolution['status'] {
    if (!allowed(actor)) return 'unauthorized';
    try {
      if (result.status === 'ready' && result.lease && !result.lease.authorized()) return 'reference-only';
      return result.status;
    } catch {
      return 'lookup-unavailable';
    }
  }

  return {
    async preview(actor: BotUxActor, input: ManualImport): Promise<Preview> {
      const result = await resolve(actor, input);
      const status = boundary(actor, result);
      if (status === 'ready' && result.status === 'ready') return { status, revisionKey: sourceRevisionKey(result.message.revision), ...preview(result.message) };
      return { status, fields: [], gaps: status === 'unauthorized' ? [] : ['Доступный текст объявления'] };
    },
    async import(actor: BotUxActor, input: ManualImport, revisionKey?: string) {
      const result = await resolve(actor, input);
      const status = boundary(actor, result);
      if (status !== 'ready' || result.status !== 'ready') return { status };
      if (revisionKey !== undefined && sourceRevisionKey(result.message.revision) !== revisionKey) {
        return { status: 'changed' as const };
      }
      options.accept(result.message);
      return { status: 'admitted' as const, revision: result.message.revision };
    },
  };
}
