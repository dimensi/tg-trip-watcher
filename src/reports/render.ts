import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as echarts from 'echarts';
import satori, { type Font } from 'satori';
import sharp from 'sharp';

type ReportEntry = { label: string; value: string; detail?: string };

export type ReportSection =
  | { kind: 'note'; text: string }
  | { kind: 'rows'; title: string; rows: readonly ReportEntry[] }
  | { kind: 'chart'; title: string; unit: string; labels: readonly string[];
      series: readonly { name: string; values: readonly (number | null)[] }[]; chart: 'line' | 'bar' }
  | { kind: 'calendar'; title: string; days: readonly ReportEntry[] };

export type ReportView = {
  title: string;
  subtitle: string;
  freshness: string;
  highlight?: { week: string; amount: string; unit: string; difference?: string; firstWeek: string };
  sections: readonly ReportSection[];
};

type ReportScope = { ownerId: string; filter: string; freshness: string };
type ChartSection = Extract<ReportSection, { kind: 'chart' }>;
type Style = Record<string, string | number>;
type Element = { type: 'div' | 'img'; props: { style?: Style; children?: string | Element[]; src?: string; width?: number; height?: number } };
type Section = { content: ReportSection; summary?: string };

const WIDTH = 360;
const SCALE = 2;
const MAX_HEIGHT = 1600;
const PLOT_WIDTH = 302;
const PLOT_HEIGHT = 142;
const GRID = { left: 62, right: 18, top: 9, bottom: 9 };
const X_LABEL_WIDTH = 74;
const CALENDAR_HEIGHT = 70;
const MAX_SECTIONS = 6;
const MAX_ROWS = 10;
const MAX_DAYS = 31;
const MAX_POINTS = 24;
const MAX_SERIES = 3;
const MAX_ACTIVE = 2;
const MAX_BACKLOG = 4;
const MAX_CACHE_ENTRIES = 24;
const MAX_CACHE_BYTES = 12 * 1024 * 1024;
const CACHE_TTL = 2 * 60 * 1000;
const NO_DATA = 'Нет данных за выбранный период';
const INK = '#142841';
const MUTED = '#41576d';
const WHITE = '#ffffff';
const PALE = '#eef4f8';
const RULE = '#d5e0e9';
const SERIES = [
  { color: '#124ca0', symbol: 'circle', stroke: 'solid' },
  { color: '#12614e', symbol: 'diamond', stroke: 'dashed' },
  { color: '#a03c26', symbol: 'triangle', stroke: 'dotted' },
] as const;

const segmenter = new Intl.Segmenter('ru', { granularity: 'grapheme' });
const compactNumber = new Intl.NumberFormat('ru-RU', { notation: 'compact', maximumFractionDigits: 2 });
const cache = new Map<string, { png: Buffer; expiresAt: number }>();
const inFlight = new Map<string, Promise<Buffer>>();
const backlog: (() => void)[] = [];
let active = 0;
let cacheBytes = 0;
let fontLoad: Promise<Font[]> | undefined;

async function loadFonts(): Promise<Font[]> {
  fontLoad ??= Promise.all(([['Regular', 400], ['Bold', 700]] as const).map(async ([face, weight]) => ({
    name: 'Noto Sans',
    weight,
    data: await readFile(join(__dirname, '../../assets/reports', `NotoSans-${face}.ttf`)),
  }))).catch((error: unknown) => {
    fontLoad = undefined;
    throw error;
  });
  return fontLoad;
}

function shorten(value: string, limit: number): string {
  const clean = value.trim().replace(/\s+/gu, ' ');
  if (clean.length <= limit) return clean;
  const chars: string[] = [];
  for (const { segment } of segmenter.segment(clean)) {
    chars.push(segment);
    if (chars.length > limit) break;
  }
  if (chars.length <= limit) return clean;
  // Preserve both ends using separate scans, without allocating every grapheme.
  const tail = segmenter.segment(clean);
  const suffix: string[] = [];
  let cursor = clean.length - 1;
  for (let index = 0; index < Math.floor(limit / 5); index++) {
    const last = tail.containing(cursor);
    if (!last) break;
    suffix.unshift(last.segment);
    cursor = last.index - 1;
  }
  let prefix = chars.slice(0, limit - suffix.length - 1).join('');
  let ending = suffix.join('');
  if (!/\s/u.test(chars[limit - suffix.length - 1])) {
    const space = prefix.lastIndexOf(' ');
    if (space >= prefix.length * 0.65) prefix = prefix.slice(0, space);
  }
  if (cursor >= 0 && !/\s/u.test(clean[cursor])) {
    const space = ending.indexOf(' ');
    if (space >= 0 && space < ending.length * 0.55) ending = ending.slice(space + 1);
  }
  return `${prefix.trimEnd()}…${ending.trimStart()}`;
}

function entry(data: ReportEntry, calendar = false): ReportEntry {
  return {
    label: shorten(data.label, calendar ? 14 : 50),
    value: data.value.trim().replace(/\s+/gu, ' ').slice(0, 160),
    detail: data.detail && keepStart(data.detail, calendar ? 48 : 108),
  };
}

function calendarColumns(days: readonly ReportEntry[]): number {
  if (days.length === 1) return 1;
  return days.some(day => day.value.length > 15 || (day.detail?.length ?? 0) > 16) ? 2 : 3;
}

function keepStart(value: string, limit: number): string {
  const clean = value.trim().replace(/\s+/gu, ' ');
  const chars: string[] = [];
  for (const { segment } of segmenter.segment(clean)) {
    if (chars.length === limit) {
      const prefix = chars.join('');
      const space = prefix.lastIndexOf(' ');
      return `${space >= limit * 0.8 ? prefix.slice(0, space) : prefix}…`;
    }
    chars.push(segment);
  }
  return clean;
}

function prepare(section: ReportSection): Section {
  switch (section.kind) {
    case 'note':
      return { content: { kind: 'note', text: shorten(section.text, 230) } };
    case 'rows': {
      const rows = section.rows.slice(0, MAX_ROWS).map(row => entry(row));
      return {
        content: { kind: 'rows', title: shorten(section.title, 65), rows },
        summary: section.rows.length > rows.length ? `Строк: ${rows.length} из ${section.rows.length}` : undefined,
      };
    }
    case 'calendar': {
      const days = section.days.slice(0, MAX_DAYS).map(day => entry(day, true));
      return {
        content: { kind: 'calendar', title: shorten(section.title, 65), days },
        summary: section.days.length > days.length ? `Дней: ${days.length} из ${section.days.length}` : undefined,
      };
    }
    case 'chart': {
      const offset = Math.max(0, section.labels.length - MAX_POINTS);
      const labels = section.labels.slice(offset).map(label => shorten(label, 60));
      const series = section.series.slice(0, MAX_SERIES).map(item => ({
        name: keepStart(item.name, 85),
        values: labels.map((_, i) => {
          const value = item.values[i + offset];
          return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 1e12 ? value : null;
        }),
      }));
      const parts = [
        offset ? `Последние ${labels.length} из ${section.labels.length} точек` : '',
        section.series.length > series.length ? `Рядов: ${series.length} из ${section.series.length}` : '',
      ].filter(Boolean);
      return {
        content: { kind: 'chart', chart: section.chart, title: shorten(section.title, 65), unit: shorten(section.unit, 22), labels, series },
        summary: parts.join(' · ') || undefined,
      };
    }
  }
}

function box(children: Element[], style: Style = {}): Element {
  return { type: 'div', props: { children, style: { display: 'flex', flexShrink: 0, ...style } } };
}

function label(children: string, size: number, lines = 1, style: Style = {}): Element {
  return {
    type: 'div',
    props: {
      children,
      style: {
        fontSize: size, lineHeight: 1.25, lineClamp: lines, maxHeight: size * 1.25 * lines,
        overflow: 'hidden', wordBreak: 'break-word', ...style,
      },
    },
  };
}

function panel(children: Element[]): Element {
  return box(children, { flexDirection: 'column', gap: 6, backgroundColor: WHITE, borderRadius: 12, padding: 12 });
}

function ticks(section: ChartSection, values: number[]): { min: number; max: number; interval: number } {
  let min = Math.min(...values);
  let max = Math.max(...values);
  if (section.chart === 'bar') {
    min = Math.min(min, 0);
    max = Math.max(max, 0);
  }
  if (min === max) {
    if (min === 0) return { min: 0, max: 1, interval: 0.25 };
    const padding = Math.abs(min) * 0.05;
    min -= padding;
    max += padding;
  }
  const raw = Math.max((max - min) / 3, 0.000001);
  const power = 10 ** Math.floor(Math.log10(raw));
  const interval = ([1, 2, 2.5, 5, 10].find(step => step * power >= raw) ?? 10) * power;
  return { min: Math.floor(min / interval) * interval, max: Math.ceil(max / interval) * interval, interval };
}

async function drawPlot(section: ChartSection, axis: ReturnType<typeof ticks>, grid: typeof GRID): Promise<Element> {
  const chart = echarts.init(null, undefined, { width: PLOT_WIDTH, height: PLOT_HEIGHT, renderer: 'svg', ssr: true });
  let svg: string;
  try {
    chart.setOption({
      animation: false,
      grid: { ...grid, outerBoundsMode: 'none' },
      xAxis: {
        type: 'category',
        data: section.labels.map((_, i) => String(i)),
        boundaryGap: section.chart === 'bar' || section.labels.length === 1,
        axisLabel: { show: false },
        axisTick: { show: false },
        axisLine: { show: true, onZero: false, lineStyle: { color: '#8296a8' } },
      },
      yAxis: {
        type: 'value',
        ...axis,
        axisLabel: { show: false },
        splitLine: { show: true, lineStyle: { color: RULE } },
      },
      series: section.series.map((item, i): echarts.SeriesOption => {
        const style = SERIES[i];
        const data = item.values.map(value => value ?? '-');
        if (section.chart === 'bar') {
          return {
            type: 'bar',
            data,
            barMaxWidth: 19,
            itemStyle: {
              color: i === 0 ? style.color : WHITE,
              borderColor: style.color,
              borderWidth: i === 0 ? 0 : 1.5,
              borderType: i === 2 ? 'dashed' : 'solid',
            },
          };
        }
        return {
          type: 'line',
          data,
          symbol: style.symbol,
          symbolSize: 6,
          showAllSymbol: true,
          connectNulls: false,
          lineStyle: { color: style.color, width: 2, type: style.stroke },
          itemStyle: { color: style.color },
        };
      }),
    });
    svg = chart.renderToSVGString();
  } finally {
    chart.dispose();
  }
  const png = await sharp(Buffer.from(svg), { density: 72 * SCALE }).png().toBuffer();
  return {
    type: 'img',
    props: { src: `data:image/png;base64,${png.toString('base64')}`, width: PLOT_WIDTH, height: PLOT_HEIGHT },
  };
}

function tickText(value: number): string {
  const magnitude = Math.abs(value);
  if (magnitude !== 0 && magnitude < 0.01) return value.toExponential(0);
  return compactNumber.format(value);
}

function legendMark(kind: ChartSection['chart'], index: number): Element {
  const { color, symbol } = SERIES[index];
  let mark: Style;
  if (kind === 'bar') {
    mark = index === 0 ? { backgroundColor: color } : {
      border: `1.5px ${index === 1 ? 'solid' : 'dashed'} ${color}`,
    };
  } else {
    const silhouette: Record<typeof symbol, Style> = {
      circle: { borderRadius: 5 },
      diamond: { transform: 'rotate(45deg)' },
      triangle: { clipPath: 'polygon(50% 0%, 100% 100%, 0% 100%)' },
    };
    mark = { backgroundColor: color, ...silhouette[symbol] };
  }
  return box([box([], { width: 10, height: 10, ...mark })], {
    width: 21, justifyContent: 'center', alignItems: 'center',
  });
}

async function chartContent(section: ChartSection): Promise<Element[]> {
  const values = section.series.flatMap(item => item.values).filter((value): value is number => value !== null);
  if (values.length === 0) return [label(NO_DATA, 13, 1, { color: MUTED })];
  const axis = ticks(section, values);
  const grid = section.chart === 'line' && section.labels.length > 1
    ? { ...GRID, right: X_LABEL_WIDTH / 2 } : GRID;
  const plot = await drawPlot(section, axis, grid);
  const legend = section.series.map((item, i) => box([
    legendMark(section.chart, i),
    label(item.name, 12, 2, { width: PLOT_WIDTH - 21, color: MUTED }),
  ]));
  const verticalTicks = Math.round((axis.max - axis.min) / axis.interval);
  const yLabels = Array.from({ length: verticalTicks + 1 }, (_, i) => box(
    [label(tickText(Number((axis.max - i * axis.interval).toPrecision(10))), 12, 1, { color: MUTED })],
    {
      position: 'absolute', width: GRID.left - 6, justifyContent: 'flex-end',
      left: 0, top: GRID.top - 6 + i * (PLOT_HEIGHT - GRID.top - GRID.bottom) / verticalTicks,
    },
  ));
  const plotArea = box([plot, ...yLabels], { position: 'relative', width: PLOT_WIDTH, height: PLOT_HEIGHT });
  const indexes = [...new Set([0, Math.floor((section.labels.length - 1) / 2), section.labels.length - 1])];
  const xLabels = indexes.map(index => {
    const length = section.labels.length;
    const centered = section.chart === 'bar' || length === 1;
    const ratio = centered ? (index + 0.5) / length : index / (length - 1);
    const center = grid.left + ratio * (PLOT_WIDTH - grid.left - grid.right);
    const width = indexes.length > 1 ? X_LABEL_WIDTH : 124;
    const left = Math.min(PLOT_WIDTH - width, Math.max(0, center - width / 2));
    const source = section.labels[index];
    const day = /^\d{1,2} [а-яё]+(?=[, ]|$)/iu.exec(source)?.[0];
    const text = shorten(day ?? source, indexes.length > 1 ? 12 : 22);
    return box([label(text, 12, 2, { color: MUTED, maxWidth: width })], {
      width, justifyContent: 'center', position: 'absolute', left, top: 0,
    });
  });
  return [
    ...legend,
    plotArea,
    box(xLabels, { position: 'relative', width: PLOT_WIDTH, height: 25 }),
  ];
}

function wideValue(row: ReportEntry): boolean {
  return row.value.length > 16;
}

function rowsContent(rows: readonly ReportEntry[]): Element[] {
  return rows.map(row => {
    const wide = wideValue(row);
    const valueWidth = wide ? PLOT_WIDTH : 142;
    const value = box([label(row.value, 13, wide ? 3 : 2, { maxWidth: valueWidth, fontWeight: 700 })], {
      width: valueWidth, justifyContent: 'flex-end',
    });
    const name = label(row.label, 13, 2, { width: wide ? PLOT_WIDTH : PLOT_WIDTH - valueWidth - 10, fontWeight: 700 });
    return box([
      box([name, value], wide
        ? { flexDirection: 'column', gap: 2 }
        : { justifyContent: 'space-between', alignItems: 'flex-start' }),
      ...(row.detail ? [label(row.detail, 11, 2, { width: PLOT_WIDTH, color: MUTED })] : []),
    ], { flexDirection: 'column', gap: 3, paddingTop: 6, paddingBottom: 6, borderTop: `1px solid ${RULE}` });
  });
}

function calendarContent(days: readonly ReportEntry[]): Element[] {
  const columns = calendarColumns(days);
  const cellWidth = (PLOT_WIDTH - (columns - 1) * 6) / columns;
  return [box(days.map(day => box([
    label(day.label, 11, 1, { fontWeight: 700, lineHeight: 1.1 }),
    label(day.value, 12, 2, { fontWeight: 700, lineHeight: 1.1 }),
    ...(day.detail ? [label(day.detail, 10, 2, { color: MUTED, lineHeight: 1.1 })] : []),
  ], {
    flexDirection: 'column', gap: 1, width: cellWidth, height: CALENDAR_HEIGHT,
    padding: '3px 6px', backgroundColor: PALE, borderRadius: 6,
  })), { flexWrap: 'wrap', gap: 6, width: PLOT_WIDTH })];
}

async function renderSection({ content, summary }: Section): Promise<Element> {
  if (content.kind === 'note') return panel([label(content.text || NO_DATA, 13, 5, { color: MUTED })]);
  let body: Element[];
  switch (content.kind) {
    case 'rows':
      body = rowsContent(content.rows);
      break;
    case 'calendar':
      body = content.days.length ? calendarContent(content.days) : [];
      break;
    case 'chart':
      body = await chartContent(content);
      break;
  }
  return panel([
    label(content.title, 16, 2, { fontWeight: 700 }),
    ...(content.kind === 'chart' && content.unit ? [label(content.unit, 12, 1, { fontWeight: 700, color: MUTED })] : []),
    ...(body.length ? body : [label(NO_DATA, 13, 1, { color: MUTED })]),
    ...(summary ? [label(summary, 11, 2, { color: MUTED })] : []),
  ]);
}

// Upper bounds account for each text clamp, gap and border at logical resolution.
function sectionHeight({ content, summary }: Section): number {
  const header = 75 + (summary ? 34 : 0);
  switch (content.kind) {
    case 'note': return 110;
    case 'rows': return header + Math.max(24, content.rows.reduce((height, row) =>
      height + (wideValue(row) ? 97 : 46) + (row.detail ? 31 : 0), 0));
    case 'calendar': return header + Math.max(24, Math.ceil(content.days.length / calendarColumns(content.days)) * (CALENDAR_HEIGHT + 6) - 6);
    case 'chart': return header + PLOT_HEIGHT + 61 + content.series.length * 36;
  }
}

function prepareView(view: ReportView) {
  const sections: Section[] = [];
  let space = MAX_HEIGHT - 220;
  for (const raw of view.sections.slice(0, MAX_SECTIONS)) {
    const section = prepare(raw);
    const cost = sectionHeight(section) + 10;
    if (cost > space) break;
    space -= cost;
    sections.push(section);
  }
  if (view.sections.length > sections.length) {
    sections.push({ content: { kind: 'note', text: `Разделов показано: ${sections.length} из ${view.sections.length}` } });
  }
  if (sections.length === 0) sections.push({ content: { kind: 'note', text: NO_DATA } });
  return {
    title: shorten(view.title, 72) || 'Отчёт',
    subtitle: shorten(view.subtitle, 105),
    freshness: shorten(view.freshness, 95),
    sections,
  };
}

async function renderPng(view: ReturnType<typeof prepareView>): Promise<Buffer> {
  const header = box([
    label(view.title, 24, 2, { fontWeight: 700, color: WHITE }),
    ...(view.subtitle ? [label(view.subtitle, 13, 2, { color: WHITE })] : []),
    ...(view.freshness ? [label(view.freshness, 11, 2, { color: '#c9daed' })] : []),
  ], { flexDirection: 'column', gap: 6, backgroundColor: INK, borderRadius: 12, padding: 14 });
  const sections: Element[] = [];
  for (const section of view.sections) sections.push(await renderSection(section));
  return renderMobilePng(box([header, ...sections], {
    width: WIDTH, flexDirection: 'column', gap: 10, padding: 17, backgroundColor: PALE,
    color: INK, fontFamily: 'Noto Sans',
  }));
}

export async function renderMobilePng(element: Parameters<typeof satori>[0]): Promise<Buffer> {
  const svg = await satori(element, { width: WIDTH, fonts: await loadFonts() });
  const image = sharp(Buffer.from(svg), { density: 72 * SCALE, limitInputPixels: WIDTH * SCALE * MAX_HEIGHT * SCALE });
  const metadata = await image.metadata();
  if (metadata.width !== WIDTH * SCALE || !metadata.height || metadata.height > MAX_HEIGHT * SCALE) {
    throw new Error('Report image exceeds its dimensions');
  }
  return image.png().toBuffer();
}

function evict(key: string) {
  const existing = cache.get(key);
  if (existing) cacheBytes -= existing.png.length;
  cache.delete(key);
}

function remember(key: string, png: Buffer) {
  if (png.length > MAX_CACHE_BYTES) return;
  const now = Date.now();
  for (const [id, value] of cache) {
    if (value.expiresAt <= now) evict(id);
  }
  for (const id of cache.keys()) {
    if (cache.size < MAX_CACHE_ENTRIES && cacheBytes + png.length <= MAX_CACHE_BYTES) break;
    evict(id);
  }
  cache.set(key, { png, expiresAt: now + CACHE_TTL });
  cacheBytes += png.length;
}

export async function renderReport(view: ReportView, scope: ReportScope): Promise<Buffer> {
  const prepared = prepareView(view);
  const key = createHash('sha256').update(JSON.stringify([scope.ownerId, scope.filter, scope.freshness, prepared])).digest('hex');
  const cached = cache.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    cache.delete(key);
    cache.set(key, cached);
    return Buffer.from(cached.png);
  }
  if (cached) evict(key);
  const pending = inFlight.get(key);
  if (pending) return Buffer.from(await pending);
  if (active >= MAX_ACTIVE && backlog.length >= MAX_BACKLOG) throw new Error('Report renderer is busy');

  const render = new Promise<Buffer>((resolve, reject) => {
    const run = () => {
      active++;
      void renderPng(prepared).then(png => {
        remember(key, png);
        resolve(png);
      }, reject).finally(() => {
        inFlight.delete(key);
        active--;
        backlog.shift()?.();
      });
    };
    if (active >= MAX_ACTIVE) backlog.push(run);
    else run();
  });
  inFlight.set(key, render);
  return Buffer.from(await render);
}
