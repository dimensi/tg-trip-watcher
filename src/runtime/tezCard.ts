import sharp from 'sharp';
import { renderMobilePng } from '../reports/render';
import { TezRotation } from './tezRotation';
import { tezFlightNote, tezHotelName, tezMeal, tezPrice, tezStay, type TezQuote } from '../sources/tezQuote';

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

/** A deliberately narrow interpretation of the hotel's own location field. */
export function createTezHotelAreas(request = globalThis.fetch, clock = Date.now) {
  const cache = new Map<string, { expires: number; area?: string }>();
  const rotation = new TezRotation();
  const lookup = async (id: string, signal: AbortSignal, admit: () => Promise<boolean>): Promise<string | undefined> => {
    if (!/^[1-9]\d*$/u.test(id) || signal.aborted) return;
    const saved = cache.get(id);
    if (saved && saved.expires > clock()) return saved.area;
    if (!await admit() || signal.aborted) return;
    rotation.attempted(id);
    let area: string | undefined;
    try {
      const page = await read(request, `${pageOrigin}/hotel.html?id=${id}`,
        AbortSignal.any([signal, AbortSignal.timeout(5_000)]), 768 * 1024, /^text\/html\b/i);
      const html = page?.toString('utf8');
      if (html && /\bHOTEL_ID\s*=\s*(\d+)\s*,/u.exec(html)?.[1] === id) {
        area = /<p>\s*<b>\s*Расположение:\s*<\/b>\s*<br\s*\/?>\s*в районе\s+([\p{L}][\p{L}\p{M}\s-]{0,49}?)(?=\s*[,.;<])/iu.exec(html)?.[1]?.trim();
      }
    } catch {
      // Unavailable or unparseable pages never establish a location.
    }
    if (signal.aborted) return;
    cache.delete(id);
    if (cache.size >= 128) cache.delete(cache.keys().next().value!);
    cache.set(id, { area, expires: clock() + (area ? 3_600_000 : 300_000) });
    return area;
  };
  return async (hotels: number[], signal: AbortSignal, admit: () => Promise<boolean>) => {
    const areas = new Map<number, string>();
    for (const id of rotation.ordered(hotels, String)) {
      const area = await lookup(String(id), signal, admit);
      if (area) areas.set(id, area);
    }
    return areas;
  };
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
              .rotate().resize(656, 248, { fit: 'cover' }).jpeg({ quality: 82 }).toBuffer();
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

export function renderTezCard(quote: TezQuote, image: Buffer | undefined) {
  const route = [quote.origin, quote.resort ?? quote.stayCountry].filter(Boolean).join(' — ');
  return renderMobilePng(stack([
    ...(image ? [{ type: 'img', props: { src: `data:image/jpeg;base64,${image.toString('base64')}`,
      width: 328, height: 124, style: { borderRadius: 12 } } }] : []),
    stack([
      text(route, { fontSize: 16, fontWeight: 700, color: '#9bdacd' }),
      text(tezHotelName(quote), { fontSize: 22, fontWeight: 700, lineHeight: 1.12 }),
    ], { gap: 3 }),
    stack([
      text(tezPrice(quote.price), { color: '#103432', fontSize: 38, fontWeight: 700, lineHeight: 1.05 }),
      text(quote.adults === 1 ? '1 взрослый · 1 номер' : '2 взрослых · 1 номер', { color: '#244b48', fontSize: 17 }),
    ], { borderRadius: 12, backgroundColor: '#d9f5ed', padding: '8px 12px', gap: 2 }),
    stack([
      text(`Заезд ${tezStay(quote)}`, { fontSize: 17, fontWeight: 700 }),
      text(`${quote.room ?? 'Тип номера не указан'} · ${tezMeal(quote)}`, { fontSize: 16, color: '#c7dce0' }),
    ], { gap: 2 }),
    text(tezFlightNote(quote.external), { fontSize: 16, color: '#9bdacd' }),
  ], { width: 360, gap: 8, padding: 16, backgroundColor: '#123536', color: '#ffffff', fontFamily: 'Noto Sans' }));
}
