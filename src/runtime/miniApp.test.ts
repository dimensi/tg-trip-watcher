import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { ChatCompletion } from 'openai/resources/chat/completions';
import type { BotUxPorts } from '../bot/ux';
import { TravelStore } from '../storage';
import { createSQLiteBotPorts } from './botPorts';
import { createMiniApp, verifyMiniAppData } from './miniApp';
import { openSearchAi } from './searchAi';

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
  let mutations = 0;
  const storage = new TravelStore(join(dir,'travel.sqlite'));
  const authorization = {ownerUserId:()=>owner,configuredChatId:()=>configured};
  const local = {diagnostics:async()=>'',previewManualImport:async()=>({fields:[],gaps:[]})};
  const sqlite = createSQLiteBotPorts(storage,authorization,local);
  const searchAi = openSearchAi(':memory:',async () => ({
    choices:[{finish_reason:'stop',message:{content:JSON.stringify({
      destinations:['TH'],origins:['MOW'],year:2027,minNights:12,maxNights:16,durationEvidence:'2027',directPreferred:false,
      parties:[{adults:4,children:1,rooms:1},{adults:2,children:1,rooms:1}],
    })}}],
  }) as ChatCompletion);
  const ports: BotUxPorts = {
    authorization,
    profiles:sqlite.profiles,
    sources:{list:async()=>({items:[]}),get:async()=>null},
    offers:{list:async()=>({items:[]}),get:async()=>null,compare:async()=>'',explain:async()=>'',render:card=>card},
    diagnostics:async()=>'',previewManualImport:async()=>({fields:[],gaps:[]}),
    mutate:async(actor,change,key)=>{
      if (change.kind === 'save-profile') return sqlite.mutate(actor,change,key);
      mutations++;return {status:'applied'};
    },
  };
  const app = createMiniApp({url:origin,port:3000,menu:false},
    {ports,token,clock,searchAi,bound:()=>bound,monitoring:()=>true,sourceCount:()=>3,costs:()=>'',report:()=>''});
  await new Promise<void>((resolve,reject) => app.server.once('error',reject).listen(socketPath,resolve));
  t.after(async()=>{await app.close();await searchAi.close();storage.close();rmSync(dir,{force:true,recursive:true});});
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
  assert.deepEqual(initial.searchDefaults.profile.hard.originIds,['LED']);
  assert.equal(initial.searchDefaults.profile.notifications.mode.kind,'instant');
  assert.equal(initial.searchDefaults.profile.showPotentialOffers,true);
  const profile = {id:'family',hard:{},preferred:{},travelers:[{id:'adult',role:'adult' as const,
    age:{kind:'age' as const,years:35,asOf:'2026-12-15'}}],rooms:[{id:'1',travelerIds:['adult']}],
    notifications:{timeZone:'UTC',mode:{kind:'off' as const}}};
  assert.equal((await sqlite.mutate({ownerUserId:owner,chatId:owner},{kind:'save-profile',expectedRevision:null,
    value:{profile,name:'Семья',enabled:true,instantExceptionalDeals:false}},randomUUID())).status,'applied');
  const mixed = JSON.parse((await send('/api/home',sign(owner))).body);
  assert.equal(mixed.active,1);
  assert.equal(mixed.profiles[0].name,'Семья');
  bound=false;
  assert.equal((await send('/api/home',sign(owner))).status,401);
  bound=true;
  configured=owner+1;
  assert.equal((await send('/api/home',sign(owner))).status,401);
  configured=owner;
  const draft = {kind:'draft',text:'Хотим на Пхукет в начале весны в 2027, когда еще сезон не закончился, 1 младенец, 4 взрослых или 1 младенец + два взрослых + два взрослых, подешевле. Дата рождения 2026-10-01.'};
  assert.equal((await send('/api/action',sign(owner+1),draft)).status,401);
  const drafted = await send('/api/action',sign(owner),draft);
  assert.equal(drafted.status,200);
  assert.doesNotMatch(drafted.body,/2026-10-01/);
  const [choice, extra] = JSON.parse(drafted.body).choices;
  assert.equal(extra,undefined);
  assert.deepEqual(choice.draft.pendingParty,{adults:4,children:1});
  assert.deepEqual([choice.rooms,choice.infants],[2,1]);
  assert.deepEqual(choice.draft.value.profile.hard,{originIds:['LED'],destinationIds:['HKT'],
    departureDates:{from:'2027-03-01',to:'2027-03-31'}});

  const update = {kind:'save-profile',requestId:randomUUID(),expectedRevision:mixed.profiles[0].revision,
    value:{name:'Семья',enabled:true,instantExceptionalDeals:false,profile:{...profile,
      hard:{...choice.draft.value.profile.hard,departureDates:{from:'2027-02-20',to:'2027-03-31'}},
      travelers:[...profile.travelers,...['second','third','fourth'].map(id => ({id,role:'adult',age:{kind:'unknown'}})),
        {id:'child',role:'child',age:{kind:'dob',dateOfBirth:'2026-10-01'}}],
      rooms:[{id:'1',travelerIds:['adult','second','child']},{id:'2',travelerIds:['third','fourth']}],
    }}};
  assert.equal((await send('/api/action',sign(owner),update)).status,200);
  const edited = JSON.parse((await send('/api/home',sign(owner))).body).profiles[0];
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

  const change = {kind:'offer-disposition',disposition:'favorite',id:'sample',requestId:randomUUID()};
  assert.equal((await send('/api/action',sign(owner),change,'https://elsewhere.invalid')).status,403);
  assert.equal((await send('/api/action',sign(owner),change)).status,200);
  assert.equal(mutations,1);
});
