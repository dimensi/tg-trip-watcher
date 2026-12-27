// Local-only Mini App fixture. Run after npm run build, then open the printed URL.
const { createHmac } = require('node:crypto');
const { readFileSync, mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { createMiniApp } = require('../dist/runtime/miniApp');
const { createSQLiteBotPorts } = require('../dist/runtime/botPorts');
const { openSQLiteTravelRuntime } = require('../dist/services/sqliteTravelRuntime');
const { createMatchingRuntime } = require('../dist/runtime/matching');
const { createStage1HostPorts, captureStage1InlineLinks } = require('../dist/runtime/parsing');
const { dryRunManualPaste } = require('../dist/sources/manual');
const { projectReport } = require('../dist/reports/projection');

async function main() {
  const scratch = mkdtempSync(join(tmpdir(), 'trip-ui-fixture-'));
  const origin = 'http://localhost:4173';
  const token = 'offline-fixture-token';
  const owner = 100;
  const initialTime = Date.UTC(2026,11,15);
  let time = initialTime;
  const clock = () => time;
  const parser = createStage1HostPorts();
  const { storage, pipeline } = openSQLiteTravelRuntime(join(scratch,'travel.sqlite'),{
    ...parser.parsing,...createMatchingRuntime({...parser.matching,clock}),clock,
    delivery:{async send(){throw new Error('Fixture cannot send notifications');}},
  });
  const authorization={ownerUserId:()=>owner,configuredChatId:()=>owner};
  const ports=createSQLiteBotPorts(storage,authorization,{diagnostics:async()=>'',previewManualImport:async()=>({fields:[],gaps:[]}),
    configuredChannels:()=>['@fixture_trips','@fixture_tours','@fixture_flights']},clock);
  const profile = {id:'family',hard:{destinationIds:['HKT'],originIds:['LED'],totalBudget:{amount:'400000',currency:'RUB'}},
    preferred:{},travelers:['a','b','c','d','child'].map(id=>({id,role:id==='child'?'child':'adult',
      age:id==='child'?{kind:'dob',dateOfBirth:'2026-10-01'}:{kind:'unknown'}})),
    rooms:[{id:'a',travelerIds:['a','child']},{id:'b',travelerIds:['b','c','d']}],
    notifications:{timeZone:'UTC',mode:{kind:'off'}},showPotentialOffers:true};
  const preferences={name:'Пхукет · с родителями',enabled:true,instantExceptionalDeals:false};
  storage.saveProfile(String(owner),null,{kind:'native',profile,preferences});
  storage.saveProfile(String(owner),null,{kind:'native',profile:{...profile,id:'pair',hard:{...profile.hard,totalBudget:undefined},
    travelers:profile.travelers.slice(0,2),rooms:[{id:'1',travelerIds:['a','b']}]},
  preferences:{...preferences,name:'Пхукет · вдвоём'}});
  pipeline.start();
  const observedAt = new Date(clock()).toISOString();
  for (let n=1;n<=3;n++) pipeline.acceptMessage(captureStage1InlineLinks(dryRunManualPaste({
    revision:{post:{source:'manual',peerId:'1',messageId:String(n)}},
    text:`Тур: Пхукет из Петербурга; вылет ${10+n}.03.2027; 7 ночей; ${65000+n*1000} ₽ с человека`,
    postedAt:observedAt,observedAt,
  })));
  for (let i=0;i<10;i++) await pipeline.tick();
  const app=createMiniApp({url:origin,port:4173,menu:false},{ports,token,clock,bound:()=>true,monitoring:()=>true,
    costs:()=>'',sourceSearchResults:id=>require('../dist/bot/ux/sourceSummary').tezResults([
      ...(id==='family' ? ['Расчёт на два номера недоступен.'] : []),
      'Покрытие: частичное. Запросы за 24 ч: 12/16; ошибок: 1.',
      ...Array.from({length:12},(_,i)=>`${i%2 ? 'Москва' : 'Санкт-Петербург'} → Пхукет · 2 взр. · 2027-03-${10+i}–2027-04-05 · 7–14 ноч. · ${i===11 ? 'ошибка' : 'ответ получен'}`),
      'Ориентир за 2 взрослых, 1 номер. Заезд — не дата вылета. Аэропорты, пересадки, багаж, наличие и соответствие бюджету вашей группы не подтверждены.',
      ...Array.from({length:6},(_,i)=>`Отель ${i+1} · Пхукет\nЗаезд 2027-03-${10+i} · 7 ноч. · ${148000+i*10000} RUB · Не полная цена: регулярный рейс подбирается отдельно, его стоимость не подтверждена. · 2026-12-15 00:00 UTC\nhttps://example.invalid/quote/${i+1}`),
    ],'частичное',id==='family' ? 'Расчёт на два номера недоступен.' : undefined,
      {checkIn:'2027-03-10',price:{amount:'148000',currency:'RUB'},external:true,adults:2}),
    report:(_actor,selection)=>projectReport(selection.family==='calendar' ? chartFixture() : storage,String(owner),selection,clock()),
    searchAi:{draft:async(_text,previous)=>{
      time += 6000;
      return createSearchAiFixture(previous);
    },get:()=>[],skipped:()=>0}});
  const handler=app.server.listeners('request')[0];
  app.server.removeListener('request',handler);
  app.server.on('request',(req,res)=>{
    if (req.method === 'POST' && ['/fixture-expire','/fixture-refresh'].includes(req.url)) {
      time = initialTime + (req.url === '/fixture-expire' ? 3_601_000 : 0);
      return res.writeHead(204).end();
    }
    if (req.url==='/fixture-telegram.js') return res.writeHead(200,{'Content-Type':'application/javascript'}).end(
      "window.Telegram={WebApp:{initData:new URLSearchParams(location.hash.slice(1)).get('tg') ?? '',ready(){},expand(){},enableClosingConfirmation(){},disableClosingConfirmation(){}}};");
    if (req.url==='/') return res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'}).end(
      readFileSync('assets/mini-app/index.html','utf8').replace('https://telegram.org/js/telegram-web-app.js','/fixture-telegram.js'));
    return handler(req,res);
  });
  app.server.listen(4173,'127.0.0.1',()=>{
    for (const [label,time] of [['valid',clock()],['expired',clock()-3_601_000]]) {
      const user=JSON.stringify({id:owner,is_bot:false});
      const auth_date=String(time/1000);
      const secret=createHmac('sha256','WebAppData').update(token).digest();
      const hash=createHmac('sha256',secret).update(`auth_date=${auth_date}\nuser=${user}`).digest('hex');
      console.log(label,origin+'/#'+new URLSearchParams({tg:new URLSearchParams({user,auth_date,hash}).toString()}));
    }
  });
  process.once('SIGTERM',async()=>{await app.close();await pipeline.stop();storage.close();rmSync(scratch,{recursive:true,force:true});});

  function createSearchAiFixture(previous) {
    const choice = previous ?? {draft:{expectedRevision:null,value:{...preferences,name:'Пхукет · черновик',
      profile:{...profile,id:'described',travelers:[],rooms:[]}},pendingParty:{adults:4,children:1}},
      rooms:2,infants:1,childDob:'2026-10-01'};
    return [{...choice,question:previous ? undefined : 'На сколько ночей планируете поездку?'}];
  }

  // Supply complete, comparable flight terms for a deterministic chart.
  // Other reports and the trips/offers screens read the real fixture database.
  function chartFixture() {
    const {offers}=storage.pageOwnerOfferDetails(String(owner),{profileId:'pair'});
    function rowsFor(entries,extended) { return entries.map((details,index)=>{
      const departure = Date.UTC(2027,2,8+index*7);
      const iso = offset=>new Date(departure+offset*86_400_000).toISOString().slice(0,10);
      const fare=String(extended ? index===12 ? 100000 : 200000+index*1000 : [174000,151000,182000][index]);
      const terms={...details.offer.terms,tripType:'flight',originAirport:'LED',destinationAirport:'HKT',
        departureDate:iso(0),returnDate:iso(7),checkedBags:1,flightStops:0,
        quote:{...details.offer.terms.quote,original:{kind:'exact',amount:{amount:fare,currency:'RUB'}},feeCoverage:'complete',
          flightDirection:'round-trip',eligibility:{kind:'unrestricted'}}};
      delete terms.nights;
      const evidence=Object.fromEntries(['originAirport','destinationAirport','departureDate','returnDate','checkedBags','flightStops']
        .map(field=>[field,{state:'observed'}]));
      return {...details,offer:{...details.offer,terms,evidence,quoteEvidence:{...details.offer.quoteEvidence,eligibility:{state:'observed'}}},
        matches:details.matches.map(row=>({...row,match:{...row.match,estimate:{status:'confirmed',total:{amount:fare,currency:'RUB'},
          inputs:details.offer.contributions}}}))};
    }); }
    return { listProfiles:owner=>storage.listProfiles(owner), getMessage:key=>storage.getMessage(key),
      pageOwnerOfferDetails:(_owner,query)=>({offers:query.profileId!=='pair' ? [] : query.tripType==='flight'
        ? rowsFor(Array.from({length:13},(_,i)=>offers[i%offers.length]),true) : !query.tripType ? rowsFor(offers,false) : []}) };
  }
}

void main();
