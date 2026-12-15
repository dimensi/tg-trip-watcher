import sharp from 'sharp';
import { renderMobilePng } from '../reports/render';
import { tezPrice, type TezQuote } from '../sources/tezQuote';

const pageOrigin = 'https://www.tez-tour.com';
const photoOrigin = 'https://s.tez-tour.com';
const cacheLimit = 16;
const photoLimit = 4 * 1024 * 1024;

async function read(request: typeof fetch, url: string, signal: AbortSignal, max: number, mime: RegExp) {
  const response = await request(url, { redirect: 'error', credentials: 'omit', signal });
  if (!response.body) return;
  if (!response.ok || !mime.test(response.headers.get('content-type') ?? '')
    || Number(response.headers.get('content-length')) > max) {
    await response.body.cancel();
    return;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let done = false;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) { done = true; return Buffer.concat(chunks, size); }
      size += next.value.length;
      if (size > max) return;
      chunks.push(next.value);
    }
  } finally {
    if (!done) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export function createTezHotelPhotos(request = globalThis.fetch) {
  const cache = new Map<string, { expires: number; image?: Buffer }>();
  return async (hotel: string, signal: AbortSignal) => {
    const id = /^tez:(\d+)$/u.exec(hotel)?.[1];
    if (!id || signal.aborted) return;
    const saved = cache.get(id);
    if (saved && saved.expires > Date.now()) return saved.image;
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(5_000)]);
    let image: Buffer | undefined;
    try {
      const page = await read(request, `${pageOrigin}/hotel.html?id=${id}`, deadline, 768 * 1024, /^text\/html\b/i);
      const html = page?.toString('utf8');
      const site = html && /\bSITE_HOTEL_ID\s*=\s*(\d+)\s*,/u.exec(html)?.[1];
      if (site && /\bHOTEL_ID\s*=\s*(\d+)\s*,/u.exec(html)?.[1] === id) {
        const data = await read(request, `${pageOrigin}/data/siteGalleries.html?siteHotelId=${site}&lang=ru`,
          deadline, 256 * 1024, /^(?:application\/json|text\/(?:json|plain|html))\b/i);
        const gallery = data && JSON.parse(data.toString('utf8')) as {
          success?: boolean; mainSiteGallery?: { folder?: string; name?: string };
        } | undefined;
        const photo = gallery?.success === true ? gallery.mainSiteGallery : undefined;
        if (photo?.folder === `hotel/${site}` && typeof photo.name === 'string'
          && /^[\w()-]{1,180}\.(?:jpe?g|png|webp)$/iu.test(photo.name)) {
          const bytes = await read(request, `${photoOrigin}/hotel/${site}/${encodeURIComponent(photo.name)}`,
            deadline, photoLimit, /^image\/(?:jpeg|png|webp)\b/i);
          if (bytes) {
            const resized = await sharp(bytes, { limitInputPixels: 12_000_000 })
              .rotate().resize(640, 340, { fit: 'cover' }).jpeg({ quality: 82 }).toBuffer();
            if (resized.length <= 256 * 1024) image = resized;
          }
        }
      }
    } catch {
      // A timeout, missing gallery or unsupported photograph is not a quote failure.
    }
    if (signal.aborted) return;
    cache.delete(id);
    if (cache.size === cacheLimit) cache.delete(cache.keys().next().value!);
    cache.set(id, { image, expires: Date.now() + (image ? 3_600_000 : 300_000) });
    return image;
  };
}

type Style = Record<string, string | number>;
const text = (children: string, style: Style) => ({ type: 'div', props: { children, style } });
const stack = (children: Parameters<typeof renderMobilePng>[0][], style: Style) => ({
  type: 'div', props: { children, style: { display: 'flex', flexDirection: 'column', ...style } },
});

export function renderTezCard(quote: TezQuote, image: Buffer | undefined, twoRooms: boolean) {
  const route = [quote.origin, quote.resort ?? 'Таиланд · курорт не подтверждён'].filter(Boolean).join(' — ');
  const name = quote.name.replace(/\s+[1-5]\s*\*$/u, '');
  return renderMobilePng(stack([
    text(`TEZ TOUR  /  ${route}`, { fontSize: 13, fontWeight: 700, color: '#9bdacd' }),
    ...(image ? [{ type: 'img', props: { src: `data:image/jpeg;base64,${image.toString('base64')}`,
      width: 320, height: 170, style: { borderRadius: 14 } } }] : []),
    text(name, { fontSize: 26, fontWeight: 700, lineHeight: 1.15 }),
    ...(quote.stars ? [text(`Класс отеля: ${quote.stars} *`, { fontSize: 13, color: '#a9c5cd' })] : []),
    stack([
      text(tezPrice(quote.price), { color: '#103432', fontSize: 33, fontWeight: 700 }),
      text('Ориентир за 2 взрослых · 1 номер', { color: '#244b48', fontSize: 14 }),
      ...(quote.external ? [text('Рейс подбирается отдельно. Его цена не подтверждена.', { fontSize: 13, fontWeight: 700, color: '#854218' })]
        : [text('Котировка пакета · рейс не подтверждён', { fontSize: 13, color: '#244b48' })]),
    ], { borderRadius: 14, backgroundColor: '#d9f5ed', padding: 13, gap: 4 }),
    text(`Заезд ${quote.checkIn} · ${quote.nights} ноч.`, { fontSize: 15, fontWeight: 700 }),
    text(`Питание: ${quote.meal ?? 'не указано'}`, { fontSize: 13, color: '#c7dce0' }),
    text(`Номер: ${quote.room ?? 'тип не указан'}`, { fontSize: 13, color: '#c7dce0' }),
    text('Заезд — не вылет. Наличие и цену уточняйте.', { fontSize: 12, color: '#a9c5cd' }),
    ...(twoRooms ? [text('Расчёт на два номера недоступен.', { fontWeight: 700, fontSize: 13, color: '#ffda97' })] : []),
  ], { width: 360, gap: 9, padding: 20, backgroundColor: '#123536', color: '#ffffff', fontFamily: 'Noto Sans' }));
}
