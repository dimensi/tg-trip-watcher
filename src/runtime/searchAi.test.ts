import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ChatCompletion } from 'openai/resources/chat/completions';
import { parsed, raw } from '../services/travelTestFixtures';
import { openSearchAi, searchDraftChoice } from './searchAi';
import { wholePostParser } from './wholePost';

const reply = (value: unknown) => ({
  choices: [{ finish_reason:'stop', message:{content:JSON.stringify(value)} }],
  usage: {prompt_tokens:28,completion_tokens:12,total_tokens:40},
}) as ChatCompletion;

test('approved posts still parse locally without enabled searches and resume whole-post parsing when enabled', async t => {
  const ai = openSearchAi(':memory:');
  t.after(() => ai.close());
  let localCalls = 0;
  let paidCalls = 0;
  const fallback = { version: 'fixture-1', async parse(message: ReturnType<typeof raw>) {
    localCalls++;
    return { status: 'result' as const, result: parsed(message) };
  } };
  const parser = wholePostParser(fallback, () => true, async () => {
    paidCalls++;
    return reply({ offers: [] });
  }, undefined, { test: ai.shouldSkip, local: fallback });
  const context = { signal: new AbortController().signal };
  const local = await parser.parse(raw(), context);
  assert.equal(local.status, 'result');
  assert.deepEqual([localCalls, paidCalls, ai.skipped()], [1, 0, 0]);

  ai.setActive(() => [{ owner: 'owner', id: 'family', destinations: [], keywords: false }]);
  assert.equal((await parser.parse(raw('2'), context)).status, 'result');
  assert.deepEqual([localCalls, paidCalls], [1, 1]);
});

test('known geographic mismatch skips paid extraction, unknown and broad searches fail open, keywords only see destinations', async t => {
  let requests = 0;
  const ai = openSearchAi(':memory:',async request => {
    requests++;
    assert.equal(request.messages[1].content,'["TH"]');
    return reply({ keywords:['Таиланд','Патайя','Thai vacation'] });
  });
  t.after(() => ai.close());
  const first = { owner:'owner',id:'family',destinations:['TH'] };
  ai.setActive(() => [first]);
  assert.equal(ai.shouldSkip('Горящий тур в Анталью из Москвы'),false);
  await Promise.all([ai.sync(),ai.sync()]);
  assert.equal(requests,1);
  for (const text of ['Паттайя из Москвы','Пхукет 12 ночей','DMK из Петербурга','В Патайю из Москвы','Питер, новый курорт','из Москвы в уютный отель']) {
    assert.equal(ai.shouldSkip(text),false,text);
  }
  assert.equal(ai.shouldSkip('Анталья из Москвы'),true);
  ai.setActive(() => [first,{owner:'owner',id:'broad',destinations:[]}]);
  assert.equal(ai.shouldSkip('Анталья из Москвы'),false);
  ai.setActive(() => [first]);
  ai.set(first.owner, first.id, first.destinations, []);
  assert.equal(ai.shouldSkip('Анталья из Москвы'),false);
  assert.equal(ai.skipped(),1);
  await ai.sync();
  assert.equal(requests,1);
});

test('structured choice preserves flexible year, travel duration and local child DOB without inventing ages or budget', () => {
  const input = 'Таиланд в 2027 на две недели из Питера или Москвы. Дата рождения 2018-08-12.';
  const choices = searchDraftChoice(input,{
    destinations:['TH','private unsupported input'],origins:['LED','MOW'],year:2027,minNights:12,maxNights:16,directPreferred:true,
    parties:[{adults:2,children:1,rooms:1},{adults:4,children:1,rooms:2}],
  },new Date('2026-12-15'));
  assert.deepEqual(choices.map(choice => [choice.draft.pendingParty,choice.rooms]),[
    [{adults:2,children:1},1],[{adults:4,children:1},2],
  ]);
  for (const { draft, childDob } of choices) {
    assert.equal(childDob,'2018-08-12');
    assert.deepEqual(draft.value.profile.hard.destinationIds,['TH']);
    assert.deepEqual(draft.value.profile.hard.originIds,['LED','MOW']);
    assert.deepEqual(draft.value.profile.hard.departureDates,{from:'2027-01-01',to:'2027-12-31'});
    assert.deepEqual(draft.value.profile.hard.nights,{min:12,max:16});
    assert.deepEqual(draft.value.profile.travelers,[]);
    assert.equal(draft.value.profile.hard.totalBudget,undefined);
  }
});

test('private birth details stay local; successful and failed search calls are both accounted', async t => {
  const events: unknown[] = [];
  let calls = 0;
  const ai = openSearchAi(':memory:',async request => {
    if (++calls === 2) throw new Error('offline transport');
    assert.doesNotMatch(String(request.messages[1].content),/2018|12 августа|birth details removed.*2018/);
    return reply({destinations:['TH'],origins:[],year:null,minNights:null,maxNights:null,
      directPreferred:false,parties:[{adults:2,children:1,rooms:1}]});
  },{
    begin:() => calls + 1,
    finish:(id,outcome,usage) => events.push({id,outcome,tokens:usage?.total_tokens}),
  });
  t.after(() => ai.close());
  const [choice] = await ai.draft('Таиланд, дата рождения 2018-08-12. Ребёнок родился 12 августа 2018.');
  assert.equal(choice.childDob,'2018-08-12');
  assert.deepEqual(choice.draft.value.profile.hard.originIds,['LED']);
  assert.deepEqual(await ai.generate(['TH']),[]);
  assert.deepEqual(await ai.generate(['TH']),[]);
  assert.deepEqual(events,[{id:1,outcome:'ok',tokens:40},{id:2,outcome:'failed',tokens:undefined}]);
});

test('new AI search honors explicit any origin and rejects invented departures', () => {
  const model = {destinations:['TH'],origins:['MOW'],year:null,minNights:null,maxNights:null,directPreferred:false,
    parties:[{adults:2,children:1,rooms:1}]};
  const profile = (text: string) => searchDraftChoice(text,model)[0].draft.value.profile;
  assert.deepEqual(profile('Таиланд').hard.originIds,['LED']);
  assert.deepEqual(profile('Таиланд из Питера/СПб и Москва').hard.originIds,['LED','MOW']);
  assert.equal(profile('Таиланд из любого города').hard.originIds,undefined);
});
