import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ChatCompletion } from 'openai/resources/chat/completions';
import { openSearchAi, searchDraftChoice } from './searchAi';
import { describeProfile, needsInfantAge, partyInputs, withParty } from '../bot/ux/profile';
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
});

const now = new Date('2026-12-15T12:00:00Z');
const extracted = {
  origins: ['LED'], destinations: ['TH'], year: 2027, minNights: 14, maxNights: 14,
  durationEvidence: '14 ночей', direct: 'required' as const,
  parties: [{ adults: 4, children: 1, rooms: 2 }], clarifications: ['rooms' as const],
};

test('grounded family criteria survive incomplete model output', () => {
  const familyRequest = 'Из Петербурга в Таиланд в марте или апреле 2027, 2 взрослых и младенец, плюс родители, 14 ночей, бюджет 350000 рублей, только прямой рейс.';
  const [family] = searchDraftChoice(familyRequest, extracted, now);
  assert.deepEqual(family.draft.value.profile.hard, {
    originIds: ['LED'], destinationIds: ['TH'], departureDates: { from: '2027-03-01', to: '2027-04-30' },
    nights: { min: 14, max: 14 }, totalBudget: { amount: '350000', currency: 'RUB' }, maxFlightStops: 0,
  });
  assert.deepEqual(family.draft.pendingParty, { adults: 4, children: 1 });
  assert.equal(family.rooms, 2);
  assert.equal(family.infants, 1);
  assert.match(describeProfile(family.draft), /Подтвердите число номеров/u);
  for (const parties of [[{ adults: 2, children: 1, rooms: 1 }], [{ adults: 4, children: 0, rooms: 2 }], []]) {
    const [partial] = searchDraftChoice(familyRequest, { ...extracted, parties }, now);
    assert.deepEqual(partial.draft.pendingParty, family.draft.pendingParty);
    assert.equal(partial.rooms, 2);
    assert.equal(partial.infants, 1);
    assert.equal(partial.childDob, undefined);
    const { adults, children } = partyInputs(partial.draft);
    const pendingAge = withParty({ ...partial.draft, infants: partial.infants }, adults, children);
    assert.deepEqual(pendingAge.value.profile.travelers.find(person => person.role === 'child')?.age, { kind: 'unknown' });
    assert.equal(needsInfantAge(pendingAge), true);
  }
  const [uncertain] = searchDraftChoice('В Таиланд в марте или мае 2027, бюджет 350 тысяч, пусть будут родители или дети.',
    { ...extracted, parties: [], clarifications: ['party'] }, now);
  assert.equal(uncertain.draft.pendingParty, undefined);
  assert.deepEqual(uncertain.draft.value.profile.hard, {
    originIds: ['LED'], destinationIds: ['TH'], departureDates: undefined, nights: undefined, totalBudget: undefined,
  });
  assert.deepEqual(uncertain.draft.clarifications,
    ['Уточните, кто едет.', 'Уточните даты вылета.', 'Уточните общий бюджет и валюту.']);
});

test('restore an explicit resort and merge only equivalent party layouts', () => {
  const request = 'Хотим на Пхукет в начале весны в 2027, когда еще сезон не закончился, 1 младенец, 4 взрослых или 1 младенец + два взрослых + два взрослых, подешевле';
  const model = { ...extracted, origins: [], clarifications: [], parties: [
    { adults: 4, children: 1, rooms: 1 }, { adults: 2, children: 1, rooms: 1 },
  ] };
  for (const destinations of [['TH'], []]) {
    for (const parties of [model.parties, ...model.parties.map(party => [party])]) {
      const choices = searchDraftChoice(request, { ...model, destinations, parties }, now);
      assert.equal(choices.length, 1);
      const [choice] = choices;
      assert.deepEqual(choice.draft.pendingParty, { adults: 4, children: 1 });
      assert.equal(choice.rooms, 2);
      assert.equal(choice.infants, 1);
      assert.deepEqual(choice.draft.value.profile.hard, {
        originIds: ['LED'], destinationIds: ['HKT'], departureDates: { from: '2027-03-01', to: '2027-03-31' },
        nights: undefined, totalBudget: undefined,
      });
    }
  }
  const choices = searchDraftChoice('Из любого города, куда угодно, например на Пхукет. 1 младенец + 2 взрослых + 2 взрослых или 2 взрослых и 1 младенец.',
    { ...model, origins: ['LED'], destinations: ['HKT'] }, now);
  assert.deepEqual(choices.map(({ draft }) => draft.pendingParty), [{ adults: 4, children: 1 }, { adults: 2, children: 1 }]);
  assert.ok(choices.every(({ draft }) => draft.value.profile.hard.originIds === undefined
    && draft.value.profile.hard.destinationIds === undefined));
});
