import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { z } from 'zod';
import { SearchProfileSchema } from '../domain/profile';
import { families, filters, initialReport, reportText, type ReportSelection } from '../reports/projection';
import type { ReportView } from '../reports/render';
import { searchSummary, type BotUxActor, type BotUxPorts, type OfferView } from '../bot/ux';
import { dateWindow, dialogueDraft, dialogueReview, editProfile, newProfile, searchPlaces, validateProfile } from '../bot/ux/profile';
import { noTezResults, type SourceSearchResults } from '../bot/ux/sourceSummary';
import { channelLocator } from '../telegram/channelLocator';
import type { MiniAppConfig } from './miniAppConfig';
import { destinationsOf, type SearchAi, type SearchDraftChoice } from './searchAi';

export type { MiniAppConfig } from './miniAppConfig';

const telegramUser = z.object({ id: z.number().int().positive(), is_bot: z.literal(false).optional() });
export function verifyMiniAppData(raw: string, token: string, owner: number, now: number): boolean {
  if (!raw || raw.length > 8192 || !Number.isSafeInteger(owner) || owner <= 0) return false;
  const fields = new Map<string,string>();
  for (const [key, value] of new URLSearchParams(raw)) {
    if (!/^[a-z_]+$/.test(key) || fields.has(key) || /[\r\n]/u.test(value)) return false;
    fields.set(key, value);
  }
  const hash = fields.get('hash') ?? '';
  if (!/^[a-f0-9]{64}$/.test(hash)) return false;
  fields.delete('hash');
  const check = [...fields.keys()].sort().map(key => key + '=' + fields.get(key)).join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(token).digest();
  const expected = createHmac('sha256', secret).update(check).digest();
  if (!timingSafeEqual(expected, Buffer.from(hash, 'hex'))) return false;
  const date = fields.get('auth_date') ?? '';
  if (!/^\d{1,12}$/.test(date)) return false;
  const age = now - Number(date) * 1000;
  const chatType = fields.get('chat_type');
  if (age < -30_000 || age > 3600_000 || (chatType && !['private', 'sender'].includes(chatType))) return false;
  try { return telegramUser.parse(JSON.parse(fields.get('user') ?? '')).id === owner; } catch { return false; }
}

const sourceRef = { id:z.string().min(1).max(100), expectedRevision:z.string().regex(/^\d{1,16}$/), requestId:z.uuid() };
const input = z.discriminatedUnion('kind', [
  z.object({kind:z.literal('add-source'), locator:z.string().trim().min(1).max(512).refine(value => !!channelLocator(value)), requestId:z.uuid()}),
  z.object({kind:z.literal('set-source-enabled'), ...sourceRef, enabled:z.boolean()}),
  z.object({kind:z.literal('remove-source'), ...sourceRef}),
  z.object({ kind: z.literal('save-profile'), value: z.object({ name: z.string().trim().min(1).max(80),
    enabled: z.boolean(), instantExceptionalDeals: z.boolean(), profile: SearchProfileSchema }),
    expectedRevision: z.string().max(32).nullable(), requestId: z.uuid() }),
  z.object({ kind: z.literal('delete-profile'), id: z.string().max(100),
    expectedRevision: z.string().max(32), requestId: z.uuid() }),
  z.object({ kind: z.literal('offer-disposition'), disposition: z.enum(['favorite', 'unfavorite', 'dismiss', 'restore']),
    id: z.string().max(1024), requestId: z.uuid() }),
  z.object({ kind: z.literal('compare'), ids: z.array(z.string().max(1024)).min(2).max(4) }),
  z.object({ kind: z.literal('draft'), text: z.string().trim().min(1).max(1500),
    id: z.string().min(1).max(100).optional(), continuation: z.uuid().optional() }),
  z.object({ kind: z.literal('keywords'), id: z.string().max(100), words: z.array(z.string().max(100)).max(80).optional() }),
]);

async function body(req: IncomingMessage): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 32_768) throw new Error('Body too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export function createMiniApp<P>(config: MiniAppConfig, deps: {
  ports: BotUxPorts<P>; token: string; bound(actor: BotUxActor): boolean; monitoring(): boolean;
  sourceCount?(): number; sourceSearchResults?: SourceSearchResults;
  costs(): string; report(actor: BotUxActor, selection: ReportSelection): string | ReportView;
  searchAi?: SearchAi; clock(): number;
}) {
  const { ports, token, bound, monitoring, searchAi, clock } = deps;
  const origin = new URL(config.url).origin;
  const places = searchPlaces();
  const assets = new Map([['/', ['index.html', 'text/html']], ['/style.css', ['style.css', 'text/css']],
    ['/app.js', ['app.js', 'text/javascript']]].map(([route, [file, mime]]) =>
      [route, { mime, bytes: readFileSync(join('assets/mini-app', file)) }] as const));
  let closed = false;
  let busy = false;
  let lastAi = -Infinity;
  const conversations = new Map<string, { owner: number; expires: number; choice: SearchDraftChoice }>();
  const requests = new Set<Promise<void>>();
  function actor(req: IncomingMessage): BotUxActor | undefined {
    const owner = ports.authorization.ownerUserId();
    const auth = req.headers.authorization;
    if (closed || owner === null || owner !== ports.authorization.configuredChatId() || !auth?.startsWith('tma ')
      || !verifyMiniAppData(auth.slice(4),token,owner,clock())) return;
    const selected = { ownerUserId: owner, chatId: owner };
    return bound(selected) ? selected : undefined;
  }
  function json(res: ServerResponse, status: number, value: unknown) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(value));
  }
  const costs = () => deps.costs() + (searchAi ? '\nПропущено по ключевым словам: ' + searchAi.skipped() : '');
  async function serve(req: IncomingMessage, res: ServerResponse) {
    res.setHeader('Cache-Control','no-store');
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self' https://telegram.org; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'");
    const url = new URL(req.url ?? '/', origin);
    const asset = assets.get(url.pathname);
    if (asset && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': asset.mime + '; charset=utf-8' }).end(asset.bytes);
      return;
    }
    if (!url.pathname.startsWith('/api/')) return json(res,404,{});
    const owner = actor(req);
    if (!owner) return json(res,401,{});
    if (req.headers.origin && req.headers.origin !== origin) return json(res,403,{});
    if (req.method === 'GET' && url.pathname === '/api/profile') {
      const profile = await ports.profiles.get(owner,z.string().min(1).max(100).parse(url.searchParams.get('id')));
      return json(res,200,profile ? {revision:profile.revision} : null);
    }
    if (req.method === 'GET' && url.pathname === '/api/channels') {
      const page = await ports.sources.list(owner,{limit:50,cursor:url.searchParams.get('cursor') ?? undefined});
      return json(res,200,page);
    }
    if (req.method === 'GET' && url.pathname === '/api/home') {
      const profiles = await ports.profiles.list(owner,{limit:100});
      const sources = deps.sourceCount?.() ?? (await ports.sources.list(owner,{limit:100})).items.filter(s => s.enabled).length;
      const overview = ports.profiles.overview?.(owner);
      const count = async (view: OfferView) => {
        let cursor: string | undefined;
        let total = 0;
        do {
          const page = await ports.offers.list(owner,view,{limit:100,cursor});
          total += page.items.length;
          cursor = page.nextCursor;
        } while (cursor && total < 1000);
        return { total, more: !!cursor };
      };
      const [best, favorites] = await Promise.all([count('best'), count('favorites')]);
      return json(res,200,{ owner: owner.ownerUserId, monitoring: monitoring(), active: overview?.active ?? profiles.items.filter(saved => saved.enabled).length, profiles: profiles.items.map(saved => {
        const sourceResults = deps.sourceSearchResults?.(saved.profile.id);
        return {...saved,
        summary: searchSummary(saved.profile),
        dates: saved.profile.hard.departureDates && dateWindow(saved.profile.hard.departureDates),
        facts: ports.profiles.facts?.(owner,saved.profile.id),
        sourceResults: sourceResults?.details, tez: sourceResults?.summary ?? noTezResults,
        keywords: searchAi?.get(String(owner.ownerUserId),saved.profile.id,destinationsOf(saved.profile),saved.profile.intent?.keywords) ?? [] };
      }),
      sources, best, favorites, ai: !!searchAi, places, searchDefaults: newProfile().value });
    }
    if (req.method === 'GET' && url.pathname === '/api/offers') {
      const view = z.enum(['recent','best','cheapest','favorites','history','hidden']).parse(url.searchParams.get('view') ?? 'best');
      const { items, nextCursor } = await ports.offers.list(owner,view,{limit:24,cursor:url.searchParams.get('cursor') ?? undefined,
        profileId: url.searchParams.get('profile') ?? undefined});
      return json(res,200,{items:items.map(ports.offers.render),nextCursor});
    }
    if (req.method === 'GET' && url.pathname === '/api/reports') {
      const selection: ReportSelection = {
        family: z.enum(Object.keys(families) as [ReportSelection['family'], ...ReportSelection['family'][]]).parse(url.searchParams.get('family') ?? initialReport.family),
        filter: z.enum(Object.keys(filters) as [ReportSelection['filter'], ...ReportSelection['filter'][]]).parse(url.searchParams.get('filter') ?? initialReport.filter),
        days: z.union([z.literal(7),z.literal(30),z.literal(90)]).parse(Number(url.searchParams.get('days') ?? initialReport.days)),
        profileId: url.searchParams.get('profile') ?? undefined,
      };
      const report = deps.report(owner,selection);
      if (typeof report === 'string') return json(res,200,{text:report,costs:costs(),families,filters});
      const { renderReport } = await import('../reports/render');
      const image = await renderReport(report,{ownerId:String(owner.ownerUserId),filter:JSON.stringify(selection),freshness:report.freshness});
      if (res.destroyed) return;
      if (actor(req)?.ownerUserId !== owner.ownerUserId) return json(res,401,{});
      return json(res,200,{text:reportText(report,12_000),image:image.toString('base64'),highlight:report.highlight,costs:costs(),families,filters});
    }
    if (req.method !== 'POST' || url.pathname !== '/api/action') return json(res,404,{});
    if (req.headers.origin !== origin || req.headers['content-type']?.split(';')[0] !== 'application/json') return json(res,403,{});
    const action = input.parse(await body(req));
    if (actor(req)?.ownerUserId !== owner.ownerUserId) return json(res,401,{});
    if (action.kind === 'compare') return json(res,200,{text:await ports.offers.compare(owner,action.ids)});
    if (action.kind === 'save-profile' || action.kind === 'delete-profile' || action.kind === 'offer-disposition'
      || action.kind === 'add-source' || action.kind === 'set-source-enabled' || action.kind === 'remove-source') {
      const { requestId, ...mutation } = action;
      const result = await ports.mutate(owner,mutation,requestId);
      return json(res,result.status === 'applied' ? 200 : 409,result);
    }
    if (!searchAi) return json(res,503,{});
    const saved = action.kind === 'keywords' ? await ports.profiles.get(owner,action.id) : null;
    if (action.kind === 'keywords' && !saved) return json(res,404,{});
    const destinations = saved ? destinationsOf(saved.profile) : [];
    if (action.kind === 'keywords' && action.words) {
      searchAi.set(String(owner.ownerUserId),action.id,destinations,action.words);
      return json(res,200,{words:searchAi.get(String(owner.ownerUserId),action.id,destinations)});
    }
    if (busy || clock() - lastAi < 5000) return json(res,429,{});
    busy = true;
    lastAi = clock();
    try {
      if (action.kind === 'draft') {
        const now = clock();
        for (const [key, value] of conversations) if (value.expires <= now) conversations.delete(key);
        let previous: SearchDraftChoice | undefined;
        if (action.continuation) {
          const conversation = conversations.get(action.continuation);
          if (!conversation || conversation.owner !== owner.ownerUserId) return json(res,410,{});
          previous = conversation.choice;
        } else if (action.id) {
          const profile = await ports.profiles.get(owner,action.id);
          if (!profile) return json(res,404,{});
          previous = { draft: editProfile(profile,false), rooms: profile.profile.rooms.length || 1 };
        }
        const choices = (await searchAi.draft(action.text,previous)).map(choice => {
          if (choice.question) return choice;
          const draft = dialogueDraft(choice);
          return validateProfile(draft) ? { ...choice, draft } : choice;
        });
        const reviews = choices.map(choice => !choice.question && validateProfile(choice.draft) ? dialogueReview(choice.draft) : null);
        const continuations = choices.map(choice => {
          while (conversations.size >= 100) conversations.delete(conversations.keys().next().value!);
          const key = randomUUID();
          conversations.set(key,{owner:owner.ownerUserId,expires:now + 30 * 60_000,choice});
          return key;
        });
        return json(res,200,{choices,continuations,reviews});
      }
      const words = await searchAi.generate(destinations,true);
      return json(res,200,{words});
    } finally { busy = false; }
  }
  const server = createServer({ requestTimeout: 15_000, headersTimeout: 6000, maxHeaderSize: 16_384 }, (req,res) => {
    const pending = serve(req,res).catch(error => {
      if (!res.headersSent) json(res,error instanceof z.ZodError || error instanceof SyntaxError ? 400 : 503,{});
    });
    requests.add(pending);
    void pending.finally(() => requests.delete(pending));
  });
  return { server, async close() {
    closed = true;
    const closing = new Promise<void>(resolve => { server.close(() => resolve()); });
    server.closeAllConnections();
    await Promise.all([closing,Promise.allSettled(requests)]);
  } };
}

export function startMiniApp<P>(config: MiniAppConfig, deps: Parameters<typeof createMiniApp<P>>[1]) {
  const app = createMiniApp(config,deps);
  const ready = new Promise<void>((resolve,reject) => {
    app.server.once('error',reject);
    app.server.listen(config.port,'0.0.0.0',resolve);
  });
  void ready.catch(() => undefined);
  return { ready, async close() {
    await ready.catch(() => undefined);
    await app.close();
  } };
}
