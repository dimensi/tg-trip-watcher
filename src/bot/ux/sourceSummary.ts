import type { TezQuote } from '../../sources/tezQuote';

export function tezResults(lines: string[], status: string, placement?: string,
  quote?: Pick<TezQuote, 'checkIn' | 'price' | 'adults' | 'children' | 'external'>) {
  const summary = {
    status: status === 'частичное' ? 'Частичное покрытие' : status === 'окна запрошены' ? 'Окна запрошены' : status,
    ready: status === 'окна запрошены' && !placement,
    placement,
    minimum: quote && {
      date: quote.checkIn, ...quote.price, party: quote.children ? 'на состав семьи' : quote.adults === 1 ? 'за одного' : 'за двоих',
      terms: quote.external ? 'Рейс отдельно · не входит в цену' : 'Пакет · параметры рейса не подтверждены',
    },
  };
  return { details: ['TEZ TOUR', ...lines].join('\n'), summary };
}

export type SourceSearchResults = (profileId: string) => ReturnType<typeof tezResults> | undefined;
export const noTezResults = tezResults([], 'Нет данных о покрытии').summary;
