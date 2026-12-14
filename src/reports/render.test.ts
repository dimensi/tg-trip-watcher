import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { test } from 'node:test';
import sharp from 'sharp';
import { renderReport, type ReportView } from './render';

const scope = { ownerId: 'renderer-test', filter: 'all', freshness: '2026-12-14' };
const empty: ReportView = { title: 'Отчёт', subtitle: '', freshness: '', sections: [] };
const sample: ReportView = {
  title: 'Астра · стоимость поездки',
  subtitle: 'Санкт-Петербург — Анталья · 2 взрослых',
  freshness: 'Обновлено 14 декабря в 18:30',
  sections: [
    {
      kind: 'rows', title: 'Предложения',
      rows: [
        { label: 'Санкт-Петербург — Аэропорт Анталья, международный терминал', value: '112 390 ₽', detail: 'Прямой перелёт · 7 ночей' },
        { label: 'Москва — Анталья', value: '96 500 ₽', detail: 'Пересадка · без багажа' },
      ],
    },
    {
      kind: 'chart', chart: 'line', title: 'Динамика цен', unit: '₽',
      labels: ['10 дек', '11 дек', '12 декабря, вечернее обновление', '13 дек', '14 дек'],
      series: [
        { name: 'Прямые перелёты', values: [134000, 140000, 130000, 121000, 112390] },
        { name: 'С пересадкой', values: [120000, null, 115000, 109000, 96500] },
        { name: 'С багажом', values: [null, 144000, 141000, 137000, 130000] },
      ],
    },
    {
      kind: 'chart', chart: 'bar', title: 'Сравнение тарифов', unit: '₽',
      labels: ['Анталья', 'Стамбул', 'Даламан'],
      series: [
        { name: 'С багажом', values: [113000, 138000, 128000] },
        { name: 'Без багажа', values: [90000, 110000, 91000] },
        { name: 'Пакет', values: [99000, 150000, 109000] },
      ],
    },
    {
      kind: 'calendar', title: 'Календарь вылетов',
      days: [
        { label: '12 декабря', value: '113 480 ₽', detail: 'Есть места' },
        { label: '13 декабря', value: '—', detail: 'Нет данных' },
        { label: '14 декабря', value: '112 390 ₽', detail: 'Есть места' },
      ],
    },
  ],
};

test('renders bounded rows, line and bar charts, and Cyrillic calendar prices', async () => {
  const png = await renderReport(sample, scope);
  const { width, height, format } = await sharp(png).metadata();
  assert.equal(format, 'png');
  assert.equal(width, 720);
  assert.ok(height && height >= 1200 && height <= 3200, `height: ${height}`);
  const pixels = await sharp(png).removeAlpha().raw().toBuffer();
  const seriesColors = ['124ca0', '12614e', 'a03c26'].map(hex => Buffer.from(hex, 'hex'));
  for (const color of seriesColors) {
    let count = 0;
    for (let pos = 0; pos < pixels.length; pos += 3) {
      if (pixels[pos] === color[0] && pixels[pos + 1] === color[1] && pixels[pos + 2] === color[2]) count++;
    }
    assert.ok(count >= 35, `missing plotted series color ${color.toString('hex')}`);
  }
  if (process.env.REPORT_TEST_PNG) await writeFile(process.env.REPORT_TEST_PNG, png, { flag: 'wx' });
});

test('renders explicit no-data state and distinct Cyrillic and ruble glyphs', async () => {
  const png = await renderReport(empty, scope);
  const metadata = await sharp(png).metadata();
  assert.equal(metadata.width, 720);
  assert.ok(metadata.height && metadata.height >= 200);
  const glyphView = (text: string): ReportView => ({ ...empty, sections: [{ kind: 'note', text }] });
  const cyrillic = await renderReport(glyphView('Б'), scope);
  const ruble = await renderReport(glyphView('₽'), scope);
  const space = await renderReport(glyphView(' '), scope);
  assert.notDeepEqual(cyrillic, ruble);
  assert.notDeepEqual(space, cyrillic);
  assert.notDeepEqual(space, ruble);
});

test('retains comparison amounts, quote basis and chart currency beside a long title', async () => {
  const quote = { label: 'Пакет с размещением и трансфером', value: '234 567 890,12 EUR',
    detail: 'На профиль · расчётная сумма · Исходная цена 715 EUR с человека · Длинное описание условий размещения и тарифа' };
  const chart = {
    kind: 'chart' as const, chart: 'line' as const,
    title: 'История цены на семейный пакет с длительным размещением на Пхукете',
    unit: 'EUR', labels: ['2026-10-01', '2026-10-02'], series: [{ name: 'За семью', values: [2780, 2345] }],
  };
  const view = (unit = chart.unit, price = quote.value, detail = quote.detail): ReportView => ({
    ...empty,
    sections: [
      { kind: 'rows', title: 'Пакет и отдельные компоненты', rows: [
        { ...quote, value: price, detail },
        { label: 'Перелёт', value: '930,00 EUR' },
        { label: 'Жильё', value: '550,00 EUR' },
        { label: 'Перелёт и жильё', value: '1 480,00 EUR' },
      ] },
      { ...chart, unit },
      { kind: 'calendar', title: 'Вылеты SVO — HKT', days: [
        { label: '2026-10-01', value: '2 345,00 EUR', detail: 'На профиль · подтверждено' },
        { label: '2026-10-02', value: '715,00 EUR', detail: 'С человека · исходная цена' },
      ] },
    ],
  });
  const png = await renderReport(view(), scope);
  assert.equal((await sharp(png).metadata()).width, 720);
  assert.notDeepEqual(await renderReport(view('USD'), scope), png);
  assert.notDeepEqual(await renderReport(view('EUR', '234 567 890,13 EUR'), scope), png);
  assert.notDeepEqual(await renderReport(view('EUR', quote.value, quote.detail.replace('715', '716')), scope), png);
  if (process.env.REPORT_MONEY_TEST_PNG) {
    await sharp(png).resize({ width: 360 }).png().toFile(process.env.REPORT_MONEY_TEST_PNG);
  }
});

test('caps sections, days and label lengths while retaining a renderable image', async () => {
  const long = 'Необыкновенно длинная подпись отправления в Санкт-Петербург '.repeat(120);
  const view: ReportView = {
    title: long, subtitle: long, freshness: long,
    sections: Array.from({ length: 100 }, () => ({
      kind: 'calendar' as const, title: long,
      days: Array.from({ length: 100 }, () => ({ label: long, value: `${long} 13 000 ₽`, detail: long })),
    })),
  };
  const { width, height } = await sharp(await renderReport(view, scope)).metadata();
  assert.equal(width, 720);
  assert.ok(height && height >= 2000 && height <= 3200, `height: ${height}`);
});

test('coalesces work and isolates cache by content, owner, filter and freshness', async t => {
  const prototype = Object.getPrototypeOf(sharp()) as sharp.Sharp;
  const rasterize = t.mock.method(prototype, 'png');
  const privateScope = { ...scope, ownerId: 'cache-owner' };
  const [first, joined] = await Promise.all([
    renderReport(empty, privateScope), renderReport(empty, privateScope),
  ]);
  assert.equal(rasterize.mock.callCount(), 1);
  assert.deepEqual(joined, first);
  first.fill(0);
  assert.deepEqual(await renderReport(empty, privateScope), joined);
  assert.equal(rasterize.mock.callCount(), 1);

  for (const independent of [
    { ...privateScope, ownerId: 'other-owner' },
    { ...privateScope, filter: 'direct' },
    { ...privateScope, freshness: 'new' },
  ]) {
    assert.deepEqual(await renderReport(empty, independent), joined);
  }
  assert.equal(rasterize.mock.callCount(), 4);
  const changed = await renderReport({ ...empty, title: 'Другой отчёт' }, privateScope);
  assert.notDeepEqual(changed, joined);
  assert.equal(rasterize.mock.callCount(), 5);
});

test('bounds pending distinct jobs and snapshots inputs before a queued render', async () => {
  const jobs = Array.from({ length: 5 }, (_, i) => renderReport(empty, { ...scope, ownerId: `queue-${i}` }));
  const note = { kind: 'note' as const, text: 'Тариф 123 ₽' };
  const view = { ...empty, sections: [note] };
  const queuedScope = { ...scope, ownerId: 'queue-5' };
  const queued = renderReport(view, queuedScope);
  note.text = 'Тариф 999 ₽';
  await assert.rejects(renderReport(empty, { ...scope, ownerId: 'queue-overload' }), /busy/);
  await Promise.all(jobs);
  const expected = await renderReport({ ...empty, sections: [{ kind: 'note', text: 'Тариф 123 ₽' }] }, scope);
  assert.deepEqual(await queued, expected);
  assert.notDeepEqual(await renderReport(view, queuedScope), expected);
});
