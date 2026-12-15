import { z } from 'zod';
import { sourceRevisionKey } from '../domain';
import type { BotUxActor, BotUxMutation, BotUxPorts, PageRequest, SavedProfile } from '../bot/ux';
import type { BotOwnerAccess } from '../bot/access';
import { compareOfferSummary, projectOfferCard, type OfferCardInput } from '../notifier/presentation';
import type { OfferSelection, OwnerOfferDetails, StoredOwnerSource, StoredProfile, TravelStore } from '../storage';

export interface BotRuntimePorts extends Pick<BotUxPorts, 'previewManualImport' | 'previewAdmission' | 'diagnostics' | 'llm'> {
  importAdmission?(actor: Parameters<BotUxPorts['previewManualImport']>[0],
    input: Extract<BotUxMutation, { kind: 'manual-import' }>['input'], revisionKey: string):
    Promise<{ status: 'applied' | 'conflict' | 'rejected' }>;
  /** Apply the committed catalog. Repeated or older generations must be safe for the host. */
  reloadSources?(actor: BotUxActor, snapshot: { generation: number; sources: readonly StoredOwnerSource[] }): Promise<void>;
}

const selectionTuple = z.tuple([z.string().min(1), z.number().int().nonnegative(), z.boolean()]);
const unavailable = 'Предложение уже недоступно.';

function selectionId({ versionId, generation }: OfferSelection, history: boolean): string {
  return Buffer.from(JSON.stringify([versionId, generation, history])).toString('base64url');
}

function parseSelection(value: string) {
  if (value.length > 1024) return undefined;
  try {
    const [versionId, generation, history] = selectionTuple.parse(JSON.parse(Buffer.from(value, 'base64url').toString()));
    return { selection: { versionId, generation }, history };
  } catch {
    return undefined;
  }
}

export function offerCardInput(details: OwnerOfferDetails, history = false): OfferCardInput {
  return {
    offer: details.offer, actionId: selectionId(details.selection, history),
    matches: details.matches.map(({ match }) => match),
    deal: details.matches.find(({ score }) => score !== undefined)?.score,
    source: { url: details.links[0] },
    profileNames: new Map(details.matches.map(({ match, name }) => [match.profileId, name ?? match.profileId])),
  };
}

function savedProfile(row: StoredProfile | undefined): SavedProfile | null {
  if (row?.data.kind !== 'native') return null;
  return {
    ...row.data.preferences ?? { name: row.profileId, enabled: true, instantExceptionalDeals: true },
    profile: row.data.profile, revision: String(row.revision),
  };
}

function pageById<T>(rows: readonly T[], { limit, cursor }: PageRequest, rowId: (row: T) => string) {
  const start = cursor === undefined ? 0 : rows.findIndex((row) => rowId(row) === cursor) + 1;
  if (cursor !== undefined && start === 0) return { items: [] };
  const items = rows.slice(start, start + limit);
  return { items, nextCursor: start + limit < rows.length && items.length ? rowId(items[items.length - 1]) : undefined };
}

function revisionToken(value: string): number | undefined {
  const revision = Number(value);
  return Number.isSafeInteger(revision) && revision > 0 && String(revision) === value ? revision : undefined;
}

export function createSQLiteBotPorts(storage: TravelStore, authorization: BotOwnerAccess,
  local: BotRuntimePorts, clock = Date.now): BotUxPorts<OfferCardInput> {
  const ownerFor = ({ ownerUserId, chatId }: BotUxActor) => {
    const owner = authorization.ownerUserId();
    if (owner === null || owner !== ownerUserId || owner !== chatId || owner !== authorization.configuredChatId()) {
      throw new Error('Unauthorized bot actor');
    }
    return String(owner);
  };
  const project = (input: OfferCardInput) => projectOfferCard(input, new Date(clock()));
  const offer = (actor: BotUxActor, id: string) => {
    const owner = ownerFor(actor);
    const ref = parseSelection(id);
    const details = ref && storage.getOwnerOfferDetails(owner, ref.selection, ref.history);
    return details && ref ? offerCardInput(details, ref.history) : null;
  };
  return {
    authorization, llm: local.llm,
    profiles: {
      overview(actor) {
        const profiles = storage.listProfiles(ownerFor(actor));
        const legacy = profiles.find(({data}) => data.kind === 'legacy')?.data;
        const active = profiles.filter(({data}) => data.kind === 'native' && data.preferences?.enabled !== false).length;
        if (legacy?.kind !== 'legacy') return { active };
        const f = legacy.filters;
        return { active, legacy: { active: legacy.notifications === 'instant', conditions: [
          'Макс. цена: ' + (f.maxPrice === undefined ? 'не задана' : f.maxPrice + ' ₽'),
          'Города вылета: ' + (f.departureCities.join(', ') || 'любые'),
          'Города прилёта: ' + (f.arrivalCities.join(', ') || 'любые'),
          'Ночей: ' + (f.minNights ?? '—') + ' — ' + (f.maxNights ?? '—'),
          'Даты: ' + (f.dateFrom ?? '—') + ' — ' + (f.dateTo ?? '—'),
        ].join('\n') } };
      },
      async list(actor, request) {
        const profiles = storage.listProfiles(ownerFor(actor)).flatMap((row) => {
          const saved = savedProfile(row);
          return saved ? [saved] : [];
        });
        return pageById(profiles, request, ({ profile }) => profile.id);
      },
      async get(actor, id) { return savedProfile(storage.getProfile(ownerFor(actor), id)); },
    },
    sources: {
      async list(actor, request) {
        const { sources } = storage.ownerSourceSnapshot(ownerFor(actor));
        return pageById(sources.map((source) => ({ ...source, revision: String(source.revision) })), request, (source) => source.id);
      },
      async get(actor, id) {
        const source = storage.getOwnerSource(ownerFor(actor), id);
        return source ? { ...source, revision: String(source.revision) } : null;
      },
    },
    previewManualImport(actor, input) { ownerFor(actor); return local.previewManualImport(actor, input); },
    previewAdmission: local.previewAdmission && ((actor, input) => {
      ownerFor(actor);
      return local.previewAdmission!(actor, input);
    }),
    diagnostics(actor) { ownerFor(actor); return local.diagnostics(actor); },
    offers: {
      async list(actor, view, page) {
        const history = view === 'history';
        const result = storage.pageOwnerOfferDetails(ownerFor(actor), {
          ...page, order: view === 'best' ? 'best' : 'recent', favoritesOnly: view === 'favorites', history,
        });
        return { items: result.offers.map((details) => offerCardInput(details, history)), nextCursor: result.nextCursor };
      },
      async get(actor, id) { return offer(actor, id); },
      async compare(actor, ids) {
        const owner = ownerFor(actor);
        const refs = ids.slice(0, 4).map(parseSelection);
        if (refs.some((ref) => !ref)) return unavailable;
        const cards = storage.compareOwnerOfferDetails(owner, refs.flatMap((ref) => ref
          ? [{ ...ref.selection, history: ref.history }] : []));
        const rows = cards.map((details, index) => {
          if (!details) return `${index + 1}. ${unavailable}`;
          const history = refs[index]?.history ?? false;
          const input = offerCardInput(details, history);
          const revision = details.offer.contributions[0].ref.revision;
          const observedAt = storage.getMessage(sourceRevisionKey(revision))?.observedAt;
          return `${index + 1}. ${compareOfferSummary(input, history, observedAt)}`;
        }).join('\n\n');
        return 'Ориентировочное сравнение. Семейные суммы относятся к указанному профилю и условиям каждого предложения. '
          + 'Проверка наличия и оформление у поставщика выполняются отдельно.\n\n' + rows;
      },
      async explain(actor, id) { const input = offer(actor, id); return input ? project(input).body : unavailable; },
      render: project,
    },
    async mutate(actor, mutation, requestId) {
      const owner = ownerFor(actor);
      const updateSources = async (change: Parameters<TravelStore['applyOwnerMutation']>[2]) => {
        const status = storage.applyOwnerMutation(owner, requestId, change);
        if (status === 'applied' && local.reloadSources) {
          try {
            await local.reloadSources(actor, storage.ownerSourceSnapshot(ownerFor(actor)));
          } catch {
            return { status, message: 'Изменение сохранено. Не удалось обновить наблюдение.' };
          }
        }
        return { status };
      };
      switch (mutation.kind) {
        case 'save-profile': {
          const { profile, ...preferences } = mutation.value;
          const token = mutation.expectedRevision;
          const expectedRevision = token === null ? null : revisionToken(token);
          if (expectedRevision === undefined) return { status: 'conflict' };
          return { status: storage.applyOwnerMutation(owner, requestId, {
            kind: 'save-profile', profile, preferences, expectedRevision,
          }) };
        }
        case 'offer-disposition': {
          const ref = parseSelection(mutation.id);
          if (!ref) return { status: 'conflict' };
          return { status: storage.applyOwnerMutation(owner, requestId, {
            kind: 'offer-disposition', selection: ref.selection, disposition: mutation.disposition,
          }) };
        }
        case 'add-source': return updateSources(mutation);
        case 'set-source-enabled':
        case 'remove-source': {
          const expectedRevision = revisionToken(mutation.expectedRevision);
          if (expectedRevision === undefined) return { status: 'conflict' };
          return mutation.kind === 'set-source-enabled'
            ? updateSources({ kind: mutation.kind, sourceId: mutation.id, enabled: mutation.enabled, expectedRevision })
            : updateSources({ kind: mutation.kind, sourceId: mutation.id, expectedRevision });
        }
        case 'manual-import':
          if (local.importAdmission) return mutation.revisionKey
            ? local.importAdmission(actor, mutation.input, mutation.revisionKey) : { status: 'rejected' };
          return { status: storage.applyOwnerMutation(owner, requestId, mutation) };
      }
    },
  };
}
