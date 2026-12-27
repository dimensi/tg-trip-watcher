import assert from 'node:assert/strict';
import { tezResults } from '../bot/ux/sourceSummary';
import { createHmac, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { projectReport } from '../reports/projection';
import { openSQLiteTravelRuntime } from '../services/sqliteTravelRuntime';
import { dryRunManualPaste } from '../sources/manual';
import { createSQLiteBotPorts } from './botPorts';
import { createMatchingRuntime } from './matching';
import { createMiniApp, verifyMiniAppData } from './miniApp';
import { captureStage1InlineLinks, createStage1HostPorts } from './parsing';
import { newProfile } from '../bot/ux/profile';
import type { SearchAi, SearchDraftChoice } from './searchAi';

const token = 'offline-fixture-token';
const owner = 100;
const clock = () => Date.UTC(2026,11,15);
const origin = 'https://example.invalid';
function sign(id: number, ms = clock(), extra: Record<string,string> = {}) {
  const fields = { auth_date:String(Math.floor(ms/1000)), user:JSON.stringify({id,is_bot:false}),...extra };
  const check = Object.entries(fields).sort(([a],[b])=>a < b ? -1 : 1).map(([key,value])=>key+'='+value).join('\n');
  return new URLSearchParams({...fields,hash:createHmac('sha256',createHmac('sha256','WebAppData').update(token).digest())
    .update(check).digest('hex')}).toString();
}

test('Mini App validates Telegram signature, exact owner, private chat and expiration', () => {
  assert.equal(verifyMiniAppData(sign(owner),token,owner,clock()),true);
  assert.equal(verifyMiniAppData(sign(owner,clock(),{signature:'telegram-signature'}),token,owner,clock()),true);
  assert.equal(verifyMiniAppData(sign(owner+1),token,owner,clock()),false);
  assert.equal(verifyMiniAppData(sign(owner,clock()-3600_001),token,owner,clock()),false);
  assert.equal(verifyMiniAppData(sign(owner,clock()+60_000),token,owner,clock()),false);
  assert.equal(verifyMiniAppData(sign(owner,clock(),{chat_type:'group'}),token,owner,clock()),false);
  assert.equal(verifyMiniAppData(sign(owner,clock(),{user:'{"id":100,"is_bot":true}'}),token,owner,clock()),false);
  assert.equal(verifyMiniAppData(sign(owner)+'&hash=123',token,owner,clock()),false);
  assert.equal(verifyMiniAppData(sign(owner).replace('100','101'),token,owner,clock()),false);
  assert.equal(verifyMiniAppData(sign(owner),'wrong-token',owner,clock()),false);
});

test('Mini App HTTP assets and APIs enforce signed, bound owner, same-origin mutations and no-store', async t => {
  const dir = mkdtempSync(join(tmpdir(),'trip-mini-'));
  const socketPath = join(dir,'http.sock');
  let bound = true;
  let configured = owner;
  const stage1 = createStage1HostPorts();
  const { pipeline, storage } = openSQLiteTravelRuntime(join(dir,'travel.sqlite'), {
    ...createMatchingRuntime({ ...stage1.matching, clock }),
    ...stage1.parsing,
    clock,
    delivery: { async send() { return assert.fail('Notifications are off for this search'); } },
  });
  pipeline.start();
  const authorization = {ownerUserId:()=>owner,configuredChatId:()=>configured};
  const local = {diagnostics:async()=>'',previewManualImport:async()=>({fields:[],gaps:[]}),
    configuredChannels:()=>['@Fixture_Channel','https://t.me/fixture_channel','@another_channel','@third_channel']};
  const ports = createSQLiteBotPorts(storage,authorization,local,clock);
  const app = createMiniApp({url:origin,port:3000,menu:false},
    {ports,token,clock,bound:()=>bound,monitoring:()=>true,sourceCount:()=>3,costs:()=>'',sourceSearchResults:id=>tezResults([
      `TEZ TOUR · ${id}`,'Покрытие: частичное. Запросы за 24 ч: 12/16; ошибок: 1.',
      ...Array.from({length:12},()=> 'Санкт-Петербург → Пхукет · 2 взр. · 2027-03-10–2027-04-05 · 7–14 ноч. · ответ получен'),
      ...Array.from({length:6},()=> 'Отель · Пхукет\nЗаезд 2027-03-10 · 7 ноч. · 148000 RUB · Не полная цена: регулярный рейс подбирается отдельно, его стоимость не подтверждена. · 2026-12-15 00:00 UTC\nhttps://example.invalid/quote'),
    ],'частичное',undefined,{checkIn:'2027-03-10',price:{amount:'148000',currency:'RUB'},external:true,adults:2}),
      report:(actor,selection)=>projectReport(storage,String(actor.ownerUserId),selection,clock())});
  t.after(async()=>{await app.close();await pipeline.stop();storage.close();rmSync(dir,{force:true,recursive:true});});
  await new Promise<void>((resolve,reject) => app.server.once('error',reject).listen(socketPath,resolve));
  function send(path:string, data?:string, payload?:unknown, requestOrigin=origin) {
    return new Promise<{status?:number;cache?:string;body:string}>((resolve,reject) => {
      const req = request({socketPath, path, method:payload?'POST':'GET',
        headers:{ ...(data ? {Authorization:'tma '+data} : {}),
          ...(payload ? {'Content-Type':'application/json',Origin:requestOrigin} : {}) }}, response=>{
        let body='';
        response.setEncoding('utf8').on('data',chunk=>body+=chunk).on('end',()=>resolve({
          status:response.statusCode,cache:response.headers['cache-control'],body,
        }));
      });
      req.on('error',reject).end(payload ? JSON.stringify(payload) : undefined);
    });
  }
  const asset = await send('/');
  assert.equal(asset.status,200);
  assert.match(asset.body,/Поездки/);
  assert.equal(asset.cache,'no-store');
  assert.equal((await send('/api/home')).status,401);
  assert.equal((await send('/api/home',sign(owner+1))).status,401);
  assert.equal((await send('/api/home',sign(owner,clock()-3600_001))).status,401);
  const home = await send('/api/home',sign(owner));
  assert.equal(home.status,200);
  assert.equal(home.cache,'no-store');
  assert.deepEqual(JSON.parse(home.body).best,{total:0,more:false});
  const initial = JSON.parse(home.body);
  assert.equal(initial.active,0);
  assert.equal(Object.hasOwn(initial,'legacy'),false);
  assert.equal(initial.profiles.length,0);
  assert.equal(initial.sources,3);
  const channels = async () => JSON.parse((await send('/api/channels',sign(owner))).body).items;
  assert.equal((await send('/api/channels',sign(owner+1))).status,401);
  assert.equal((await channels()).length,3);
  const firstChannel = (await channels())[0];
  const pauseChannel = {kind:'set-source-enabled',requestId:randomUUID(),enabled:false,id:firstChannel.id,expectedRevision:firstChannel.revision};
  assert.equal((await send('/api/action',sign(owner),pauseChannel,'https://untrusted.invalid')).status,403);
  assert.equal((await send('/api/action',sign(owner),pauseChannel)).status,200);
  assert.equal((await send('/api/action',sign(owner),pauseChannel)).status,200);
  assert.equal((await send('/api/action',sign(owner),{...pauseChannel,requestId:randomUUID()})).status,409);
  assert.equal((await channels())[0].enabled,false);
  const remove = {kind:'remove-source',requestId:randomUUID(),id:firstChannel.id,expectedRevision:(await channels())[0].revision};
  assert.equal((await send('/api/action',sign(owner),remove)).status,200);
  assert.equal((await channels()).length,2);
  const add = (locator:string) => send('/api/action',sign(owner),{kind:'add-source',requestId:randomUUID(),locator});
  assert.equal((await add('https://example.com/fixture_channel')).status,400);
  assert.equal((await add('https://t.me/fixture_channel')).status,200);
  assert.equal((await channels())[0].enabled,true);
  assert.equal((await add('@FIXTURE_channel')).status,409);
  assert.deepEqual(initial.searchDefaults.profile.hard.originIds,['LED']);
  assert.equal(initial.searchDefaults.profile.notifications.mode.kind,'instant');
  assert.equal(initial.searchDefaults.profile.showPotentialOffers,true);
  const profile = {id:'family',hard:{},preferred:{},travelers:[{id:'adult',role:'adult' as const,
    age:{kind:'age' as const,years:35,asOf:'2026-12-15'}}],rooms:[{id:'1',travelerIds:['adult']}],
    notifications:{timeZone:'UTC',mode:{kind:'off' as const}}};
  const create = {kind:'save-profile',requestId:randomUUID(),expectedRevision:null,
    value:{profile,name:'Семья',enabled:true,instantExceptionalDeals:false}};
  assert.equal((await send('/api/action',sign(owner),create)).status,200);
  const mixed = JSON.parse((await send('/api/home',sign(owner))).body);
  assert.equal(mixed.active,1);
  assert.equal(mixed.profiles[0].name,'Семья');
  assert.match(mixed.profiles[0].sourceResults,/TEZ TOUR · family/);
  assert.equal(mixed.profiles[0].sourceResults.match(/https:/g).length,6);
  assert.deepEqual(mixed.profiles[0].tez,{status:'Частичное покрытие',ready:false,
    minimum:{date:'2027-03-10',amount:'148000',currency:'RUB',party:'за двоих',terms:'Рейс отдельно · не входит в цену'}});
  bound=false;
  assert.equal((await send('/api/home',sign(owner))).status,401);
  bound=true;
  configured=owner+1;
  assert.equal((await send('/api/home',sign(owner))).status,401);
  configured=owner;
  const draft = {kind:'draft',text:'Хотим на Пхукет в начале весны в 2027, когда еще сезон не закончился, 1 младенец, 4 взрослых или 1 младенец + два взрослых + два взрослых, подешевле. Дата рождения 2026-10-01.'};
  assert.equal((await send('/api/action',sign(owner+1),draft)).status,401);
  assert.equal((await send('/api/action',sign(owner),draft)).status,503);

  const update = {kind:'save-profile',requestId:randomUUID(),expectedRevision:mixed.profiles[0].revision,
    value:{name:'Семья',enabled:true,instantExceptionalDeals:false,profile:{...profile,
      hard:{originIds:['LED'],destinationIds:['HKT'],departureDates:{from:'2027-02-20',to:'2027-03-31'}},
      travelers:[...profile.travelers,...['second','third','fourth'].map(id => ({id,role:'adult',age:{kind:'unknown'}})),
        {id:'child',role:'child',age:{kind:'dob',dateOfBirth:'2026-10-01'}}],
      rooms:[{id:'1',travelerIds:['adult','second','child']},{id:'2',travelerIds:['third','fourth']}],
    }}};
  assert.equal((await send('/api/action',sign(owner),update)).status,200);
  const edited = JSON.parse((await send('/api/home',sign(owner))).body).profiles[0];
  assert.equal((await send('/api/profile?id=family',sign(owner+1))).status,401);
  assert.deepEqual(JSON.parse((await send('/api/profile?id=family',sign(owner))).body),{revision:edited.revision});
  assert.deepEqual(edited.profile.travelers,update.value.profile.travelers);
  assert.deepEqual(edited.profile.rooms,update.value.profile.rooms);
  assert.deepEqual(edited.profile.hard,update.value.profile.hard);
  update.expectedRevision = edited.revision;
  update.requestId = randomUUID();
  update.value.profile.hard.departureDates.to = '2027-02-19';
  assert.notEqual((await send('/api/action',sign(owner),update)).status,200);
  update.value.profile.hard.departureDates.to = '2027-03-15';
  assert.equal((await send('/api/action',sign(owner),update)).status,200);
  const reopened = JSON.parse((await send('/api/home',sign(owner))).body).profiles[0];
  assert.deepEqual(reopened.profile.hard.departureDates,{from:'2027-02-20',to:'2027-03-15'});

  // The AI transport is a deterministic local stub; the HTTP boundary owns the prior draft.
  type Choice = SearchDraftChoice & {question?:string};
  const aiCalls: {text:string; previous?:Choice}[] = [];
  const ai = {
    get:()=>[], skipped:()=>0,
    async draft(text:string, previous?:Choice):Promise<Choice[]> {
      aiCalls.push({text,previous:structuredClone(previous)});
      const prior = previous ?? {draft:newProfile(),rooms:1};
      return [{...prior,question:text === 'начинай искать' ? undefined : 'Когда летим?',
        draft:{...prior.draft,value:{...prior.draft.value,profile:{...prior.draft.value.profile,
          hard:{...prior.draft.value.profile.hard,nights:{min:7,max:7}}}}}}];
    },
  } as unknown as SearchAi;
  let now = clock();
  const aiApp = createMiniApp({url:origin,port:3000,menu:false},
    {ports,token,clock:()=>now,bound:()=>true,monitoring:()=>true,costs:()=>'',searchAi:ai,
      report:()=>''});
  const aiSocket = join(dir,'ai.sock');
  t.after(async()=>{await aiApp.close();});
  await new Promise<void>((resolve,reject)=>aiApp.server.once('error',reject).listen(aiSocket,resolve));
  const aiSend = (payload:unknown, user=owner) => new Promise<{status?:number;body:string}>((resolve,reject)=>{
    const req = request({socketPath:aiSocket,path:'/api/action',method:'POST',headers:{
      Authorization:'tma '+sign(user,now),'Content-Type':'application/json',Origin:origin,
    }},response=>{
      let body=''; response.setEncoding('utf8').on('data',chunk=>body+=chunk)
        .on('end',()=>resolve({status:response.statusCode,body}));
    });
    req.on('error',reject).end(JSON.stringify(payload));
  });
  const turn = async (payload:unknown) => {
    now += 5001;
    const response = await aiSend(payload);
    assert.equal(response.status,200,response.body);
    return JSON.parse(response.body);
  };
  const first = await turn({kind:'draft',text:'Хочу поездку'});
  assert.equal(first.choices[0].question,'Когда летим?');
  assert.equal(first.reviews[0],null);
  assert.equal(aiCalls[0].previous,undefined);
  assert.equal(JSON.parse((await send('/api/home',sign(owner))).body).profiles.length,1);
  const continued = await turn({kind:'draft',text:'неважно',continuation:first.continuations[0],
    choice:{draft:{value:{name:'подмена'}}}});
  assert.deepEqual(JSON.parse(JSON.stringify(aiCalls[1].previous)),first.choices[0]);
  assert.equal(aiCalls[1].text,'неважно');
  assert.equal(continued.choices[0].draft.value.name,first.choices[0].draft.value.name);
  assert.equal((await aiSend({kind:'draft',text:'ответ',continuation:continued.continuations[0]},owner+1)).status,401);

  const editing = await turn({kind:'draft',id:'family',text:'измени бюджет'});
  assert.equal(aiCalls[2].previous?.draft.expectedRevision,reopened.revision);
  assert.deepEqual(aiCalls[2].previous?.draft.value.profile.travelers,reopened.profile.travelers);
  assert.deepEqual(aiCalls[2].previous?.draft.value.profile.rooms,reopened.profile.rooms);
  const complete = await turn({kind:'draft',text:'начинай искать',continuation:editing.continuations[0]});
  assert.deepEqual(JSON.parse(JSON.stringify(aiCalls[3].previous)),editing.choices[0]);
  assert.deepEqual(complete.choices[0].draft.value.profile.travelers,reopened.profile.travelers);
  assert.deepEqual(complete.choices[0].draft.value.profile.rooms,reopened.profile.rooms);
  assert.match(complete.reviews[0],/7 ночей/);
  assert.equal(JSON.parse((await send('/api/profile?id=family',sign(owner))).body).revision,reopened.revision);

  // An abandoned dialogue does not write; a concurrent explicit save makes its revision stale.
  const concurrent = {...update,expectedRevision:reopened.revision,requestId:randomUUID()};
  assert.equal((await send('/api/action',sign(owner),concurrent)).status,200);
  const current = JSON.parse((await send('/api/home',sign(owner))).body).profiles[0];
  const stale = complete.choices[0].draft;
  assert.equal((await send('/api/action',sign(owner),{kind:'save-profile',value:stale.value,
    expectedRevision:stale.expectedRevision,requestId:randomUUID()})).status,409);
  reopened.revision = current.revision;
  now += 30 * 60_000 + 1;
  assert.equal((await aiSend({kind:'draft',text:'ответ',continuation:continued.continuations[0]})).status,410);
  assert.equal(aiCalls.length,4);

  const postedAt = new Date(clock()).toISOString();
  const listing = (destination: string, messageId: string) => captureStage1InlineLinks(dryRunManualPaste({
    revision: {post:{source:'manual',peerId:'1',messageId}},
    text: `Тур: ${destination} из Петербурга; вылет 10.03.2027; 7 ночей; 98000 ₽ с человека`,
    postedAt, observedAt:postedAt,
  }));
  pipeline.acceptMessage(listing('Пхукет','1'));
  pipeline.acceptMessage(listing('Анталья','2'));
  for (let tick = 0; tick < 10; tick++) await pipeline.tick();
  const best = await send('/api/offers?view=best',sign(owner));
  assert.equal(best.status,200);
  const {items} = JSON.parse(best.body);
  assert.equal(items.length,1);
  assert.match(best.body,/Пхукет|HKT/u);
  assert.doesNotMatch(best.body,/Анталья|AYT/u);
  const { text, image } = JSON.parse((await send('/api/reports?family=deals&days=7&filter=package&profile=family',sign(owner))).body);
  assert.match(text,/за 7 сут.*Только пакеты/u);
  assert.match(text,/98000 RUB · с человека/u);
  assert.equal(Buffer.from(image,'base64').subarray(1,4).toString(),'PNG');
  const flights = JSON.parse((await send('/api/reports?family=deals&days=7&filter=flight&profile=family',sign(owner))).body);
  assert.doesNotMatch(flights.text,/98000/u);

  const change = {kind:'offer-disposition',disposition:'favorite',id:items[0].id,requestId:randomUUID()};
  assert.equal((await send('/api/action',sign(owner),change,'https://elsewhere.invalid')).status,403);
  assert.equal((await send('/api/action',sign(owner),change)).status,200);
  const favorites = JSON.parse((await send('/api/offers?view=favorites',sign(owner))).body);
  assert.deepEqual(favorites.items.map(({id}: {id: string})=>id),[items[0].id]);
  const disposition = async (name:string) => send('/api/action',sign(owner),{...change,disposition:name,requestId:randomUUID()});
  assert.equal((await disposition('dismiss')).status,200);
  const scoped = JSON.parse((await send('/api/offers?view=history&profile=family',sign(owner))).body).items[0];
  const [, , historyFlag, , scope] = JSON.parse(Buffer.from(scoped.id,'base64url').toString());
  assert.equal(historyFlag,true);
  assert.equal(scope,'family');
  const comparison = JSON.parse((await send('/api/action',sign(owner),{kind:'compare',ids:[scoped.id,items[0].id]})).body);
  assert.match(comparison.text,/1\. Предложение уже недоступно/);
  assert.match(comparison.text,/2\. Предложение уже недоступно/);
  assert.equal(JSON.parse((await send('/api/offers?view=best',sign(owner))).body).items.length,0);
  assert.equal(JSON.parse((await send('/api/offers?view=hidden',sign(owner))).body).items[0].hidden,true);
  assert.equal((await disposition('restore')).status,200);
  assert.equal(JSON.parse((await send('/api/offers?view=best&profile=family',sign(owner))).body).items.length,1);
  const disable = {...update,requestId:randomUUID(),expectedRevision:reopened.revision,value:{...update.value,enabled:false}};
  assert.equal((await send('/api/action',sign(owner),disable)).status,200);
  const disabled = JSON.parse((await send('/api/home',sign(owner))).body).profiles[0];
  assert.equal(disabled.facts.found,0);
  assert.equal(JSON.parse((await send('/api/offers?view=favorites',sign(owner))).body).items[0].unavailable,true);
  const removal = {kind:'delete-profile',id:profile.id,expectedRevision:disabled.revision,requestId:randomUUID()};
  assert.equal((await send('/api/action',sign(owner),{...removal,expectedRevision:reopened.revision})).status,409);
  removal.requestId = randomUUID();
  assert.equal((await send('/api/action',sign(owner),removal)).status,200);
  assert.equal((await send('/api/action',sign(owner),removal)).status,200);
  assert.equal(JSON.parse((await send('/api/home',sign(owner))).body).profiles.length,0);
  assert.equal(JSON.parse((await send('/api/profile?id=family',sign(owner))).body),null);
  const retained = JSON.parse((await send('/api/offers?view=favorites',sign(owner))).body).items[0];
  assert.equal(retained.unavailable,true);
  assert.equal(retained.link,undefined);
  assert.equal((await send('/api/action',sign(owner),{...change,id:retained.id,disposition:'unfavorite',requestId:randomUUID()})).status,200);
  assert.equal(JSON.parse((await send('/api/offers?view=favorites',sign(owner))).body).items.length,0);
});
