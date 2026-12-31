import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ChatCompletion } from 'openai/resources/chat/completions';
import { openSearchAi } from './searchAi';
import { searchDialogue } from './searchDialogue';
import { newProfile } from '../bot/ux/profile';
import type { RawSourceMessage } from '../domain';

const reply = (value: unknown) => ({
  choices: [{ finish_reason:'stop', message:{content:JSON.stringify(value)} }],
  usage: {prompt_tokens:28,completion_tokens:12,total_tokens:40},
}) as ChatCompletion;

test('known geographic mismatch skips paid extraction, unknown and broad searches fail open, keywords only see destinations', async t => {
  let requests = 0;
  const ai = openSearchAi(':memory:',async request => {
    requests++;
    assert.equal(request.messages[1].content,'["TH"]');
    return reply({ keywords:['Таиланд','Патайя','Thai vacation'] });
  }, undefined, message => message.revision.post.peerId === '-10017');
  t.after(() => ai.close());
  const first = { owner:'owner',id:'family',destinations:['TH'] };
  ai.setActive(() => [first]);
  assert.equal(ai.shouldSkip('Горящий тур в Анталью из Москвы'),false);
  await Promise.all([ai.sync(),ai.sync()]);
  assert.equal(requests,1);
  ai.replayChanged(() => assert.fail('Filling the startup keyword cache must not replay saved posts'));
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
  ai.setActive(() => [first]);
  ai.replayChanged(() => assert.fail('Startup must not replay saved posts'));
  const off = { owner: 'owner', id: 'no-notifications', destinations: ['TR'], keywords: false };
  ai.set(off.owner, off.id, off.destinations, ['Анталья']);
  function saved(text: string, peerId: string): RawSourceMessage {
    return { text, postedAt: '2026-12-15T12:00:00Z', observedAt: '2026-12-15T12:00:00Z', entities: [], links: [],
      revision: { post: { source: 'telegram.mtproto', peerId, messageId: '1' }, contentHash: 'a'.repeat(64) } };
  }
  const other = { owner: 'owner', id: 'unmodified', destinations: ['TH'], revision: 1 };
  let active = [other];
  ai.setActive(() => active);
  active = [{ ...other, revision: 2 }];
  ai.replayChanged(() => assert.fail('Notification-only revision must not replay saved posts'));
  active = [{ ...other, revision: 2 }, { ...off, revision: 1 }];
  ai.replayChanged(relevant => {
    assert.equal(relevant(saved('Анталья', '-10017')), true);
    assert.equal(relevant(saved('Анталья', '-10018')), false);
    assert.equal(relevant(saved('Пхукет', '-10017')), false);
  });
  assert.equal(ai.shouldSkip('Анталья'), false);
  assert.equal(ai.shouldSkip('Пхукет'), false);
  ai.replayChanged(() => assert.fail('Unchanged profile scope must not replay'));
  ai.set(off.owner, off.id, off.destinations, ['Каш']);
  ai.replayChanged(relevant => {
    assert.equal(relevant(saved('Каш', '-10017')), true);
    assert.equal(relevant(saved('Пхукет', '-10017')), false);
  });
  active = [{ ...other, revision: 2 }, { ...off, revision: 2, destinations: ['EG'] }];
  ai.replayChanged(relevant => {
    assert.equal(relevant(saved('Хургада', '-10017')), true);
    assert.equal(relevant(saved('Анталья', '-10017')), false);
    assert.equal(relevant(saved('Пхукет', '-10017')), false);
  });

  let generated = 0;
  const routes = openSearchAi(':memory:', async request => {
    generated++;
    assert.equal(request.messages[1].content, '["LED"]');
    assert.match(String(request.messages[0].content), /departure cities/);
    return reply({ keywords: ['Северная столица', '.*', '(a+)+$'] });
  }, undefined, () => true);
  t.after(() => routes.close());
  const route = { ...first, origins: ['LED'], destinations: ['HKT'], terms: ['Пхукет'] };
  routes.setActive(() => [route, { ...route, id: 'another' }]);
  for (const text of ['Хургада, вылет из: #Новый_Год #СПб', 'Питер → Хургада', 'из Санкт_Петербурга',
    'Санкт‑Петербург', 'Старт: Пулково', 'LED → HRG', 'Пхукет без перелёта', 'Ката', 'Karon', 'Патонг']) {
    assert.equal(routes.shouldSkip(text), false, text);
  }
  assert.equal(routes.shouldSkip('Северная столица → Хургада'), true);
  await Promise.all([routes.sync(), routes.sync()]);
  await routes.sync();
  assert.equal(generated, 1);
  assert.equal(routes.shouldSkip('Северная столица → Хургада'), false);
  assert.equal(routes.shouldSkip('Юпитер, Хургада, вылет из Москвы'), true);
  assert.equal(routes.shouldSkip('Только Москва → Хургада'), true);
  routes.replayChanged(() => assert.fail('Generating aliases must not replay history on startup'));
  assert.deepEqual(routes.get(route.owner, route.id, route.destinations, route.terms), ['пхукет']);
  route.origins = ['MOW'];
  assert.equal(routes.shouldSkip('Северная столица → Хургада'), true);
  routes.replayChanged(relevant => {
    assert.equal(relevant(saved('Хургада, вылет Шереметьево SVO', '-10017')), true);
    assert.equal(relevant(saved('Хургада, вылет СПб', '-10017')), false);
  });
});

const now = new Date('2026-12-15T12:00:00Z');
const unchanged = { changed: false, value: null };
const answer = {
  intent: { summary: 'Семейный отдых', places: [{ country: 'Таиланд', region: 'Пхукет', area: 'Ката' }],
    must: [], prefer: ['спокойный отель'], keywords: ['Ката', 'Kata', 'Пхукет', 'Phuket'] },
  destinationsChanged: true, origins: unchanged,
  departureDates: { changed: true, value: { from: '2027-01-11', to: '2027-01-31' } },
  nights: { changed: true, value: { min: 7, max: 12 } },
  totalBudget: { changed: true, value: { amount: '200000', currency: 'RUB' } },
  direct: unchanged, party: { changed: true, value: { adults: 2, children: 1, infants: 1, rooms: 1 } },
  question: 'Откуда вылетаете?', topic: 'origin', detailQuote:null, skipped: [], finishRequested: false,
};

test('grounded family criteria survive incomplete model output', async () => {
  const [first] = await searchDialogue('Ката после 10 января до 31, 7–12 ночей, 200к за всех', undefined,
    async (schema, _instruction, input) => {
      assert.equal(JSON.parse(input).referenceDate, '2026-12-15');
      return schema.parse(answer);
    }, now);
  assert.deepEqual(first.draft.value.profile.hard.departureDates, { from: '2027-01-11', to: '2027-01-31' });
  assert.deepEqual(first.draft.value.profile.hard.nights, { min: 7, max: 12 });
  assert.deepEqual(first.draft.value.profile.hard.totalBudget, { amount: '200000', currency: 'RUB' });
  assert.equal(first.draft.value.profile.hard.originIds, undefined);
  assert.deepEqual(first.draft.value.profile.hard.destinationIds, ['HKT']);
  assert.deepEqual(first.draft.pendingParty, { adults: 2, children: 1 });
  assert.equal(first.infants, 1);
  const [continued] = await searchDialogue('из Москвы', first, async (schema, _instruction, input) => {
    const context = JSON.parse(input);
    assert.match(context.previous.question, /Петербурга.*Москву/);
    assert.ok(!input.includes(first.draft.value.profile.id));
    return schema.parse({ ...answer, destinationsChanged: false, origins: { changed: true, value: ['Москва'] },
      departureDates: unchanged, nights: unchanged, totalBudget: unchanged, party: unchanged, question: null });
  }, now);
  assert.deepEqual(continued.draft.value.profile.hard.originIds, ['MOW']);
  assert.deepEqual(continued.draft.value.profile.hard.nights, { min: 7, max: 12 });
  assert.deepEqual(continued.draft.value.profile.hard.destinationIds, ['HKT']);
  assert.equal(continued.draft.value.profile.id, first.draft.value.profile.id);
  assert.equal(continued.draft.expectedRevision, first.draft.expectedRevision);
  assert.equal(continued.question, undefined);

  const partial = { ...answer, question:null, topic:null, nights:unchanged, totalBudget:unchanged,
    party:{ changed:true, value:{adults:2, children:0, infants:0, rooms:null} },
    intent:{ ...answer.intent, places:['Фуджейра','Шарджа'].map(region=>({country:'ОАЭ',region,area:null})) } };
  const [uae] = await searchDialogue('На двоих Фуджеру или Шаржу. В январе после 10.', undefined,
    async schema => schema.parse(partial), now);
  assert.match(uae.question!, /Фуджейра или Шарджа, 11–31 января 2027, 2 взрослых/);
  assert.equal(uae.topic, 'origin');
  const follow = { ...partial, destinationsChanged:false, departureDates:unchanged, party:unchanged };
  const [flexible] = await searchDialogue('неважно',uae,async schema=>schema.parse(follow),now);
  assert.equal(flexible.topic,'nights');
  const [duration] = await searchDialogue('7–12 ночей',flexible,async schema=>schema.parse({...follow,nights:answer.nights}),now);
  assert.equal(duration.topic,'budget');
  const [ready] = await searchDialogue('неважно',duration,async schema=>schema.parse(follow),now);
  assert.equal(ready.question,undefined);
  assert.deepEqual(ready.draft.value.profile.hard.nights,answer.nights.value);
  const [early] = await searchDialogue('начинай искать',uae,async schema=>schema.parse(follow),now);
  assert.equal(early.question,undefined);
  const [both] = await searchDialogue('Оба, 7–12 ночей, до 200к',uae,async schema=>schema.parse({
    ...follow, origins:{changed:true,value:['Москва','Петербург']}, nights:answer.nights,totalBudget:answer.totalBudget,
  }),now);
  assert.deepEqual(both.draft.value.profile.hard.originIds,['MOW','LED']);
  assert.equal(both.question,undefined);
  const detail = {...follow,topic:'detail',question:'До 10 минут пешком до моря подойдёт?',detailQuote:'до моря пешком'};
  const [clarify] = await searchDialogue('Хочу до моря пешком',both,async schema=>schema.parse(detail),now);
  assert.equal(clarify.question,detail.question);
  const [settled] = await searchDialogue('Да',clarify,async schema=>schema.parse({...detail,question:'Только прямые рейсы?'}),now);
  assert.equal(settled.question,undefined);
});

test('restore an explicit resort and merge only equivalent party layouts', async () => {
  const draft = newProfile();
  const profile = { ...draft.value.profile, hard: { destinationIds: ['FUJ'], nights: { min: 14, max: 14 } },
    travelers: [{ id: 'adult1', role: 'adult' as const, age: { kind: 'unknown' as const } },
      { id: 'child1', role: 'child' as const, age: { kind: 'dob' as const, dateOfBirth: '2024-01-01' } }],
    rooms: [{ id: 'room1', travelerIds: ['adult1', 'child1'] }], tezFamilyConsent: true };
  const previous = { draft: { ...draft, expectedRevision: 'rev1', value: { ...draft.value, profile } }, rooms: 1 };
  const [updated] = await searchDialogue('теперь 7–12 ночей', previous, async (schema, _instruction, input) => {
    assert.ok(!input.includes('2024-01-01'));
    assert.ok(!input.includes('adult1'));
    return schema.parse({ ...answer, destinationsChanged: false, intent: { ...answer.intent,
      places: [{ country: 'ОАЭ', region: 'Фуджейра', area: null }] },
      departureDates: unchanged, totalBudget: unchanged, party: unchanged, question: null });
  }, now);
  assert.deepEqual(updated.draft.value.profile.hard.destinationIds, ['FUJ']);
  assert.deepEqual(updated.draft.value.profile.travelers, profile.travelers);
  assert.deepEqual(updated.draft.value.profile.rooms, profile.rooms);
  assert.equal(updated.draft.value.profile.tezFamilyConsent, true);
  assert.equal(updated.draft.expectedRevision, 'rev1');
  assert.deepEqual(updated.draft.value.profile.hard.nights, { min: 7, max: 12 });
  await assert.rejects(() => searchDialogue('неверные даты', undefined, async (schema) => schema.parse({ ...answer,
    departureDates: { changed: true, value: { from: '2027-01-31', to: '2027-01-11' } } }), now));
});
