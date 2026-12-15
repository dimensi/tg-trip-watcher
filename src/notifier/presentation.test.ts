import assert from 'node:assert/strict';
import test from 'node:test';
import {
  compareOfferSummary, formatOfferCard, formatOfferClaimDigest, projectOfferCard,
  type OfferCardInput,
} from './presentation';

const input: OfferCardInput = {
  offer: {
    logicalOfferId: 'offer', versionId: 'version', evidence: {},
    contributions: [],
    terms: {
      tripType: 'package', originId: 'Moscow', destinationId: 'Thailand',
      originAirport: 'SVO', destinationAirport: 'HKT', departureDate: '2026-12-20', returnDate: '2026-12-29',
      checkInDate: '2026-12-21', checkOutDate: '2026-12-28', nights: 7, flightStops: 0, hotelStars: 4,
      quote: {
        original: { kind: 'range', minimum: { amount: '950.50', currency: 'USD' }, maximum: { amount: '1000', currency: 'USD' } },
        basis: { kind: 'adult' }, period: 'night', certainty: 'observed', eligibility: { kind: 'unrestricted' },
        flightDirection: 'round-trip', feeCoverage: 'unknown',
        supplements: [{ id: 'child', label: 'Детский тариф', basis: { kind: 'child' },
          period: 'stay', status: 'required', amount: { kind: 'unknown' } }],
      },
    },
  },
  title: 'Пхукет <зимой> & море',
  labels: { hotel: 'Пальмы', meals: 'Завтрак', origin: 'Москва', destination: 'Таиланд' },
  source: { title: 'Канал <Туры>', postedAt: '2026-12-14T09:00:00Z', url: 'https://t.me/travel/42' },
  bookingUrl: 'https://example.com/book?a=1&b=2',
  confidence: 0.91,
  deal: { status: 'scored', score: 84, observationIds: ['one', 'two'], fx: [], explanation: 'Цена ниже обычной.' },
  profileNames: new Map([['family', 'Семейный']]),
  matches: [{
    matchId: 'match', profileId: 'family', versionId: 'version', status: 'needs-evidence',
    estimate: { status: 'unknown', explanation: 'Нужен тариф на ребёнка.' },
    reasons: [{ constraint: 'budget', priority: 'hard', outcome: 'unknown', explanation: 'Бюджет < 3000 USD' }],
  }, {
    matchId: 'stale', profileId: 'stale', versionId: 'old', status: 'eligible',
    estimate: { status: 'unknown', explanation: 'Старое совпадение' }, reasons: [],
  }],
};


test('Pattaya cards, details, comparison and digest leave unsourced child pricing out', () => {
  const quote = { ...input.offer.terms.quote!, original: { kind: 'exact' as const, amount: { amount: '78400', currency: 'RUB' } },
    basis: { kind: 'person' as const }, supplements: [] };
  const named = 'С детьми на море';
  const match = { ...input.matches![0], reasons: [{ constraint: 'familySuitability', priority: 'hard' as const,
    outcome: 'unknown' as const, explanation: 'Child fare was not provided.' }] };
  const fixture = { ...input, title: 'Паттайя', offer: { ...input.offer, terms: { ...input.offer.terms, quote } },
    profileNames: new Map([['family', named]]), matches: [match] };
  const oldIndicative = { ...fixture, matches: [{ ...match, indicative: { quote, validUntil: '2027-01-01T00:00:00Z',
    postUrl: 'https://t.me/c/1234/56', childPriceUnresolved: true } }] };
  for (const offer of [fixture, oldIndicative]) {
    const surfaces = [formatOfferCard(offer).text, projectOfferCard(offer).body,
      compareOfferSummary(offer, false), formatOfferClaimDigest([offer])!.message.text];
    for (const text of surfaces) {
      assert.match(text, /78400 RUB, с человека/u);
      assert.ok(text.includes(named));
      assert.doesNotMatch(text, /реб[её]н|детск|child fare|в том числе за детей/iu);
    }
  }
  const explicit = { ...oldIndicative, matches: [{ ...oldIndicative.matches[0],
    indicative: { ...oldIndicative.matches[0].indicative, sourceChildPriceUnresolved: true as const } }] };
  assert.match(formatOfferCard(explicit).text, /Цена для ребёнка требует уточнения/u);
});
