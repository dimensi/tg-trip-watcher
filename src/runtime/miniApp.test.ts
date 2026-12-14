import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { BotUxPorts } from '../bot/ux';
import { createMiniApp, verifyMiniAppData } from './miniApp';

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
  const ports: BotUxPorts = {
    authorization:{ownerUserId:()=>owner,configuredChatId:()=>configured},
    profiles:{list:async()=>({items:[]}),get:async()=>null},
    sources:{list:async()=>({items:[]}),get:async()=>null},
    offers:{list:async()=>({items:[]}),get:async()=>null,compare:async()=>'',explain:async()=>'',render:card=>card},
    diagnostics:async()=>'',previewManualImport:async()=>({fields:[],gaps:[]}),
    mutate:async()=>{ mutations++;return {status:'applied'}; },
  };
  const app = createMiniApp({url:origin,port:3000,menu:false},
    {ports,token,clock,bound:()=>bound,monitoring:()=>true,costs:()=>'',report:()=>''});
  await new Promise<void>((resolve,reject) => app.server.once('error',reject).listen(socketPath,resolve));
  t.after(async()=>{await app.close();rmSync(dir,{force:true,recursive:true});});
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
  bound=false;
  assert.equal((await send('/api/home',sign(owner))).status,401);
  bound=true;
  configured=owner+1;
  assert.equal((await send('/api/home',sign(owner))).status,401);
  configured=owner;
  const change = {kind:'offer-disposition',disposition:'favorite',id:'sample',requestId:randomUUID()};
  assert.equal((await send('/api/action',sign(owner),change,'https://elsewhere.invalid')).status,403);
  assert.equal((await send('/api/action',sign(owner),change)).status,200);
  assert.equal(mutations,1);
});
