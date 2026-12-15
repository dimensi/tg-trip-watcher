import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolvesEvidenceLocator, type OfferCandidate, type RawSourceMessage } from '../domain';
import { parseStage1, stage1TextMessage } from './stage1';

const noModel = {
  async reserve() { return assert.fail('Local regression must not reserve a model'); },
  llm: { async generate() { return assert.fail('Local regression must not generate'); } },
};

function excerpts(message: RawSourceMessage, evidence: NonNullable<OfferCandidate['quoteEvidence']>['original'] | undefined): string[] {
  return (evidence?.locators ?? []).map(locator => {
    assert.ok(locator.kind === 'text' && resolvesEvidenceLocator(locator, message));
    return message[locator.field]!.slice(locator.span.start, locator.span.end);
  });
}

const postedAt = '2026-12-14T22:00:00+03:00';
const suffix = 'Отель: Дубай; заезд 23.01.2027; 310 EUR за номер';

test('announcement accepts an emoji and a semicolon-separated sibling without crossing quote ownership', async () => {
  const text = '🌴 Публикуем новую подборку! ' + suffix
    + '; Тур: Анталья из Казани; вылет 24.01.2027; 42000 ₽ за двоих взрослых; стоимость для ребёнка по запросу';
  const result = await parseStage1(stage1TextMessage(text, postedAt), { model: noModel });
  assert.equal(result.status, 'success');
  assert.deepEqual(result.candidates.map(c => [c.terms.destinationId, c.terms.quote?.original, c.terms.quote?.basis]), [
    ['DXB', { kind: 'exact', amount: { amount: '310', currency: 'EUR' } }, { kind: 'room' }],
    ['AYT', { kind: 'exact', amount: { amount: '42000', currency: 'RUB' } }, { kind: 'pair' }],
  ]);
});

test('an enclosed listing in a neutral-looking intro does not become an offer', async () => {
  const result = await parseStage1(stage1TextMessage('Свежая подборка. «' + suffix + '»', postedAt));
  assert.equal(result.status, 'success');
  assert.deepEqual(result.candidates, []);
});

test('an unknown child amount is distinct from an ambiguous quoted party or conflicting attached basis', async () => {
  for (const [quote, expected] of [
    ['310 EUR за двоих взрослых; цену для ребёнка уточняйте', 'pair'],
    ['310 EUR за двоих взрослых и ребёнка', 'unknown'],
    ['310 EUR за номер, за взрослого', 'unknown'],
    ['310 EUR за номер или за взрослого', 'unknown'],
    ['310 EUR за номер либо за взрослого', 'unknown'],
    ['310 EUR за номер / за взрослого', 'unknown'],
    ['310 EUR за номер/взрослого', 'unknown'],
    ['310 EUR за номер (основной тариф) либо за взрослого', 'unknown'],
    ['310 EUR за номер либо\nза взрослого', 'unknown'],
    ['310 EUR за номер\nлибо за взрослого', 'unknown'],
    ['310 EUR за номер за ночь или за взрослого', 'unknown'],
    ['310 EUR за двоих взрослых\nДля ребёнка цена уточняется у агента', 'pair'],
    ['310 EUR за двоих взрослых (для ребёнка стоимость отдельно)', 'pair'],
    ['310 EUR за взрослого (для ребёнка цена по запросу)', 'adult'],
  ]) {
    const message = stage1TextMessage(
      'Сегодня в подборке. Отель: Дубай; заезд 23.01.2027; ' + quote, postedAt);
    const result = await parseStage1(message, { model: noModel });
    assert.ok(result.status !== 'retryable-failure');
    assert.equal(result.candidates.length, 1);
    const [candidate] = result.candidates;
    assert.equal(candidate.terms.quote?.basis.kind, expected, quote);
    assert.deepEqual(excerpts(message, candidate.quoteEvidence?.original), ['310 EUR']);
    assert.deepEqual(excerpts(message, candidate.quoteEvidence?.basis), expected === 'pair' ? ['за двоих взрослых']
      : expected === 'adult' ? ['за взрослого'] : []);
    assert.deepEqual(candidate.terms.quote?.supplements, []);
    assert.equal(candidate.terms.quote?.quotedParty, undefined);
    assert.deepEqual(candidate.terms.quote?.eligibility, { kind: 'unknown' });
  }
});






test('explicit shared dates keep live-marker price bullets as separate room variants', async () => {
  for (const header of ['Для всех вариантов:', 'Для всех предложений:']) {
    for (const marker of ['В продаже:', 'В продаже: — Архив закрыт. Актуальные предложения:']) {
      const text = header + ' Отель: Стамбул; заезд 24.05.2027; выезд 26.05.2027\n'
        + '• 380 EUR за номер; бронь https://review.example/room-a | ' + marker
        + ' — 410 EUR за номер; бронь https://review.example/room-b';
      const message = stage1TextMessage(text, postedAt);
      const result = await parseStage1(message, { model: noModel });
      assert.equal(result.status, 'success', text);
      assert.deepEqual(result.candidates.map(({ terms, quoteEvidence, sources }) =>
        [terms.destinationId, terms.checkInDate, terms.checkOutDate, terms.quote?.original,
          excerpts(message, quoteEvidence?.original), excerpts(message, quoteEvidence?.basis), sources[0].links]),
      [['IST', '2027-05-24', '2027-05-26', { kind: 'exact', amount: { amount: '380', currency: 'EUR' } },
        ['380 EUR'], ['за номер'], ['https://review.example/room-a']],
      ['IST', '2027-05-24', '2027-05-26', { kind: 'exact', amount: { amount: '410', currency: 'EUR' } },
        ['410 EUR'], ['за номер'], ['https://review.example/room-b']]], text);
    }
  }
});
