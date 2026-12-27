import { z } from 'zod';
import { areaWarning, confirmedMatch, sourceRevisionKey, type Money } from '../domain';
import { compareAmounts } from '../intelligence/itineraries/money';
import { budgetReviewOf, quoteUnit, quoteValue } from '../reports/projection';
import { isDeepStrictEqual } from 'node:util';
import type { BotUxActor, BotUxMutation, BotUxPorts, PageRequest, SavedProfile } from '../bot/ux';
import type { BotOwnerAccess } from '../bot/access';
import { compareOfferSummary, projectOfferCard, type OfferCardInput } from '../notifier/presentation';
import type { OfferSelection, OwnerOfferDetails, StoredOwnerSource, StoredProfile, TravelStore } from '../storage';

export interface BotRuntimePorts extends Pick<BotUxPorts, 'previewManualImport' | 'previewAdmission' | 'diagnostics' | 'llm'> {
  configuredChannels?(): readonly string[];
  importAdmission?(actor: Parameters<BotUxPorts['previewManualImport']>[0],
    input: Extract<BotUxMutation, { kind: 'manual-import' }>['input'], revisionKey: string):
    Promise<{ status: 'applied' | 'conflict' | 'rejected' }>;
  /** Apply the committed catalog. Repeated or older generations must be safe for the host. */
  reloadSources?(actor: BotUxActor, snapshot: { generation: number; sources: readonly StoredOwnerSource[] }): Promise<void>;
}
type OwnerCardInput = OfferCardInput & Pick<OwnerOfferDetails, 'favorite' | 'hidden' | 'unavailable'>;

const selectionTuple = z.union([z.tuple([z.string().min(1), z.number().int().nonnegative(), z.boolean()]),
  z.tuple([z.string().min(1), z.number().int().nonnegative(), z.boolean(), z.literal(true)]),
  z.tuple([z.string().min(1), z.number().int().nonnegative(), z.boolean(), z.boolean(), z.string().min(1).max(100)])]);
const unavailable = 'Предложение уже недоступно.';

function selectionId({ versionId, generation }: OfferSelection, history: boolean, unavailable?: boolean, profileId?: string): string {
  return Buffer.from(JSON.stringify([versionId, generation, history,
    ...(profileId ? [Boolean(unavailable),profileId] : unavailable ? [true] : [])])).toString('base64url');
}

function parseSelection(value: string) {
  if (value.length > 1024) return undefined;
  try {
    const [versionId, generation, history, retained, profileId] = selectionTuple.parse(JSON.parse(Buffer.from(value, 'base64url').toString()));
    return { selection: { versionId, generation }, history, retained, profileId };
  } catch {
    return undefined;
  }
}

export function offerCardInput(details: OwnerOfferDetails, history = false, profileId?: string): OwnerCardInput {
  return {
    offer: details.offer, actionId: selectionId(details.selection, history, details.unavailable, profileId),
    matches: details.matches.map(({ match }) => match),
    deal: details.matches.find(({ score }) => score !== undefined)?.score,
    source: { url: details.links[0] },
    favorite: details.favorite, hidden: details.hidden, unavailable: details.unavailable,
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
  local: BotRuntimePorts, clock = Date.now): BotUxPorts<OwnerCardInput> {
  const ownerFor = ({ ownerUserId, chatId }: BotUxActor) => {
    const owner = authorization.ownerUserId();
    if (owner === null || owner !== ownerUserId || owner !== chatId || owner !== authorization.configuredChatId()) {
      throw new Error('Unauthorized bot actor');
    }
    return String(owner);
  };
  const project = (input: OwnerCardInput) => {
    const card = projectOfferCard(input, new Date(clock()));
    const eligible = input.matches?.some(confirmedMatch);
    const review = !eligible && input.matches?.map(budgetReviewOf).find(Boolean);
    const body = review ? [
      ...(input.matches?.flatMap(match => areaWarning(match) ? [`⚠️ ${areaWarning(match)}`] : []) ?? []),
      'Требует уточнения · сумма на весь состав неизвестна',
      quoteValue(review.quote),
      review.reason === 'multi-offer-post' ? 'В публикации несколько вариантов: уточните, к какому относится цена.' : 'Уточните единицу цены у источника.',
    ].join('\n') : card.body;
    return { ...card, favorite: input.favorite, hidden: input.hidden, unavailable: input.unavailable,
      indicative: input.matches?.length ? !eligible : false,
      body: input.unavailable ? 'Недоступно: больше не подходит ни одному активному поиску.\n' + body : body,
      link: input.unavailable ? undefined : review ? review.postUrl : card.link };
  };
  const offer = (actor: BotUxActor, id: string) => {
    const owner = ownerFor(actor);
    const ref = parseSelection(id);
    const details = ref && storage.getOwnerOfferDetails(owner, ref.selection, ref.history, ref.profileId, ref.retained, true);
    return details && ref ? { ...offerCardInput(details, ref.history), actionId:id } : null;
  };
  return {
    authorization, llm: local.llm,
    profiles: {
      facts(actor, profileId) {
        const owner = ownerFor(actor);
        const family = new Map<string, Money>();
        const source = new Map<string, {amount: Money; label: string}>();
        const add = (prices: Map<string,Money>, unit: string, amount: Money) => {
          const prior = prices.get(unit);
          if (!prior || compareAmounts(amount,prior) < 0n) prices.set(unit,amount);
        };
        let found = 0, indicative = 0;
        let cursor: string | undefined;
        do {
          const page = storage.pageOwnerOfferDetails(owner,{profileId,limit:100,cursor});
          cursor = page.nextCursor;
          for (const {offer,matches} of page.offers) {
            const match = matches[0]?.match;
            if (!match) continue;
            const confirmed = confirmedMatch(match);
            if (confirmed) found++;
            else indicative++;
            const estimate = match.estimate;
            if (confirmed && (estimate.status === 'confirmed' || estimate.status === 'calculated')
              && estimate.inputs.every(input => offer.contributions.some(contribution => isDeepStrictEqual(input,contribution))))
              add(family,`${estimate.total.currency} · на весь состав (${estimate.status === 'confirmed' ? 'итог' : 'расчёт'})`,estimate.total);
            const quote = budgetReviewOf(match)?.quote ?? match.indicative?.quote
              ?? (offer.quoteEvidence?.original.state === 'observed' ? offer.terms.quote : undefined);
            if (quote && quote.original.kind !== 'unknown') {
              const amount = quote.original.kind === 'exact' ? quote.original.amount : quote.original.minimum;
              const unit = `${amount.currency} · ${quoteUnit(quote)}`;
              const key = `${unit} · ${quote.original.kind}`;
              const number = (value: Money) => Number(value.amount).toLocaleString('ru-RU',{maximumFractionDigits:8});
              if (!source.has(key) || compareAmounts(amount,source.get(key)!.amount)<0n) {
                const value = quote.original.kind === 'range' ? `${number(amount)}–${number(quote.original.maximum)}`
                  : (quote.original.kind === 'from' ? 'от ' : '') + number(amount);
                source.set(key,{amount,label:`${value} ${unit}`});
              }
            }
          }
        } while (cursor);
        const labels = (prices: Map<string,Money>) => [...prices].map(([unit, amount]) =>
          Number(amount.amount).toLocaleString('ru-RU',{maximumFractionDigits:8}) + ' ' + unit);
        return { found, indicative, familyMinima: labels(family), sourceMinima: [...source.values()].map(({label})=>label) };
      },
      overview(actor) {
        const profiles = storage.listProfiles(ownerFor(actor));
        return { active: profiles.filter(({data}) => data.preferences?.enabled !== false).length };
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
        const { sources } = storage.ownerSourceSnapshot(ownerFor(actor),local.configuredChannels?.());
        return pageById(sources.map((source) => ({ ...source, revision: String(source.revision) })), request, (source) => source.id);
      },
      async get(actor, id) {
        const source = storage.ownerSourceSnapshot(ownerFor(actor),local.configuredChannels?.()).sources.find(s => s.id === id);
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
          ...page, order: view === 'best' || view === 'cheapest' ? view : 'recent', favoritesOnly: view === 'favorites',
          hiddenOnly: view === 'hidden', retainUnavailable: view === 'favorites' || view === 'hidden', history,
        });
        return { items: result.offers.map((details) => offerCardInput(details, history, page.profileId)), nextCursor: result.nextCursor };
      },
      async get(actor, id) { return offer(actor, id); },
      async compare(actor, ids) {
        const owner = ownerFor(actor);
        const refs = ids.slice(0, 4).map(parseSelection);
        if (refs.some((ref) => !ref)) return unavailable;
        const cards = storage.compareOwnerOfferDetails(owner, refs.flatMap((ref) => ref
          ? [{ ...ref.selection, history: ref.history, profileId:ref.profileId }] : []));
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
        const status = storage.applyOwnerMutation(owner, requestId, change, local.configuredChannels?.());
        if (status === 'applied' && local.reloadSources) {
          try {
            await local.reloadSources(actor, storage.ownerSourceSnapshot(ownerFor(actor),local.configuredChannels?.()));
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
        case 'delete-profile': {
          const expectedRevision = revisionToken(mutation.expectedRevision);
          if (expectedRevision === undefined) return { status: 'conflict' };
          return { status: storage.applyOwnerMutation(owner, requestId, {
            kind: 'delete-profile', profileId: mutation.id, expectedRevision,
          }) };
        }
        case 'offer-disposition': {
          const ref = parseSelection(mutation.id);
          if (!ref) return { status: 'conflict' };
          return { status: storage.applyOwnerMutation(owner, requestId, {
            kind: 'offer-disposition', selection: ref.selection, profileId:ref.profileId, disposition: mutation.disposition,
          }) };
        }
        case 'add-source': return updateSources(mutation);
        case 'set-source-enabled':
        case 'remove-source': {
          const expectedRevision = mutation.expectedRevision === '0' ? 0 : revisionToken(mutation.expectedRevision);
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
