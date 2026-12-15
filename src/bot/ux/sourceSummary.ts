export function summarizeTez(text?: string) {
  const lines = text?.split('\n') ?? [];
  const coverage = lines.find(line => line.startsWith('Покрытие: '))?.match(/^Покрытие: ([^.]+)/u)?.[1];
  const placement = lines.find(line => /расчёт на два номера недоступен|поиск на \d+ номера? недоступен|нет точного размещения/iu.test(line));
  const reason = lines.find(line => /запрос TEZ не запланирован|источник выключен|поиск выключен|поиск недоступен/iu.test(line));
  const status = coverage === 'частичное' ? 'Частичное покрытие'
    : coverage === 'окна запрошены' ? 'Окна запрошены' : coverage ?? reason?.replace(/^TEZ TOUR · /u, '') ?? 'Нет данных о покрытии';
  const minimum = lines.find(line => line.startsWith('Заезд '))?.match(
    /^Заезд (\d{4}-\d{2}-\d{2}) · [^·]+ · (\d+(?:\.\d+)?) ([A-Z]{3}) · ([^·]+)/u);
  return { status, placement, ready: coverage === 'окна запрошены' && !placement,
    minimum: minimum && { date:minimum[1], amount:minimum[2], currency:minimum[3],
      terms: /рейс подбирается отдельно/u.test(minimum[4]) ? 'Рейс отдельно · не входит в цену' : 'Пакет · параметры рейса не подтверждены' } };
}
