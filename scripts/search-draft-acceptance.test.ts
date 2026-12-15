// Run separately from the capped risk matrix: node --import tsx --test scripts/search-draft-acceptance.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { describeProfile } from '../src/bot/ux/profile';
import { searchDraftChoice } from '../src/runtime/searchAi';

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
  const [partial] = searchDraftChoice(familyRequest, { ...extracted, parties: [{ adults: 2, children: 1, rooms: 1 }] }, now);
  assert.deepEqual(partial.draft.pendingParty, family.draft.pendingParty);
  assert.equal(partial.rooms, 2);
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
