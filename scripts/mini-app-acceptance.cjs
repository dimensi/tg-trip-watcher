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
  const clock = () => Date.UTC(2026, 11, 15);
  const parser = createStage1HostPorts();
  const { storage, pipeline } = openSQLiteTravelRuntime(join(scratch,'travel.sqlite'),{
    ...parser.parsing,...createMatchingRuntime({...parser.matching,clock}),clock,
    delivery:{async send(){throw new Error('Fixture cannot send notifications');}},
  });
  const authorization={ownerUserId:()=>owner,configuredChatId:()=>owner};
  const ports=createSQLiteBotPorts(storage,authorization,{diagnostics:async()=>'',previewManualImport:async()=>({fields:[],gaps:[]})},clock);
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
    sourceCount:()=>2,costs:()=>'',sourceSearchResults:id=>`Telegram · наблюдение активно\nTEZ TOUR · ${id==='family'?'поиск на 2 номера недоступен':'ожидается первый результат'}`,
    report:(_actor,selection)=>projectReport(selection.family==='calendar' ? chartFixture() : storage,String(owner),selection,clock()),
    searchAi:{draft:async()=>createSearchAiFixture(),get:()=>[],skipped:()=>0}});
  const handler=app.server.listeners('request')[0];
  app.server.removeListener('request',handler);
  app.server.on('request',(req,res)=>{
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

  function createSearchAiFixture() {
    return [{draft:{value:{name:'Пхукет · черновик',profile:{...profile,id:'described',travelers:[],rooms:[]}},
      pendingParty:{adults:4,children:1},clarifications:['Уточните верхнюю границу бюджета.']},rooms:2,infants:1,childDob:'2026-10-01'}];
  }

  // Supply complete, comparable flight terms for a deterministic chart.
  // Other reports and the trips/offers screens read the real fixture database.
  function chartFixture() {
    const {offers}=storage.pageOwnerOfferDetails(String(owner),{profileId:'pair'});
    const rows=offers.map((details,index)=>{
      const depart=[8,15,22][index];
      const fare=String([174000,151000,182000][index]);
      const terms={...details.offer.terms,tripType:'flight',originAirport:'LED',destinationAirport:'HKT',
        departureDate:`2027-03-${String(depart).padStart(2,'0')}`,returnDate:`2027-03-${depart+7}`,checkedBags:1,flightStops:0,
        quote:{...details.offer.terms.quote,original:{kind:'exact',amount:{amount:fare,currency:'RUB'}},feeCoverage:'complete',
          flightDirection:'round-trip',eligibility:{kind:'unrestricted'}}};
      delete terms.nights;
      const evidence=Object.fromEntries(['originAirport','destinationAirport','departureDate','returnDate','checkedBags','flightStops']
        .map(field=>[field,{state:'observed'}]));
      return {...details,offer:{...details.offer,terms,evidence,quoteEvidence:{...details.offer.quoteEvidence,eligibility:{state:'observed'}}},
        matches:details.matches.map(row=>({...row,match:{...row.match,estimate:{status:'confirmed',total:{amount:fare,currency:'RUB'},
          inputs:details.offer.contributions}}}))};
    });
    return { listProfiles:owner=>storage.listProfiles(owner), getMessage:key=>storage.getMessage(key),
      pageOwnerOfferDetails:(_owner,query)=>({offers:query.profileId==='pair' && (!query.tripType || query.tripType==='flight') ? rows : []}) };
  }
}

void main();
