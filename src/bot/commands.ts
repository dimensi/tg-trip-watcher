import { escapeHtml } from '../security/telegram';
import type { Composer, Context } from 'grammy';
import type { JsonConfig } from '../config';

type RuntimeStatus = { authorized: boolean; watching: boolean };
type ReloadRuntime = () => Promise<void>;

export const BOT_COMMANDS = [
  { command: 'start', description: 'Запустить онбординг и подключение' },
  { command: 'help', description: 'Список команд' },
  { command: 'status', description: 'Текущее состояние и настройки' },
  { command: 'filters', description: 'Показать фильтры' },
  { command: 'resetfilters', description: 'Сбросить все фильтры' },
  { command: 'setprice', description: 'Установить максимум цены' },
  { command: 'nights', description: 'Ночи: min max, одно число, или off' },
  { command: 'dates', description: 'Установить диапазон дат' },
  { command: 'addcity', description: 'Добавить город вылета' },
  { command: 'rmcity', description: 'Удалить город вылета' },
  { command: 'addarrcity', description: 'Добавить город прибытия' },
  { command: 'rmarrcity', description: 'Удалить город прибытия' },
  { command: 'reload', description: 'Перезагрузить runtime-конфигурацию' },
  { command: 'channels', description: 'Показать каналы мониторинга' },
  { command: 'addchannel', description: 'Добавить канал мониторинга' },
  { command: 'rmchannel', description: 'Удалить канал мониторинга' },
] as const;

const reply = (ctx: Context, text: string) => ctx.reply(text, { parse_mode: 'HTML', link_preview_options: { is_disabled: true } });

const HELP_TEXT = `<b>Доступные команды:</b>

/help — список команд
/status — статус бота
/filters — текущие фильтры
/resetfilters — сбросить все фильтры
/setprice 50000 — установить макс. цену
/nights 5 12 — от 5 до 12 ночей; /nights 7 — ровно 7; /nights off — без ограничения
/dates 2026-03-01 2026-09-01 — диапазон дат
/addcity Казань — добавить город вылета
/rmcity Казань — убрать город вылета
/addarrcity Стамбул — добавить город прилёта
/rmarrcity Стамбул — убрать город прилёта
/reload — перезагрузить runtime-конфигурацию
/channels — список каналов
/addchannel @deals — добавить канал
/rmchannel @deals — убрать канал`;

export const formatStatusText = (cfg: JsonConfig, status: RuntimeStatus): string => {
  const channels = cfg.telegram.channels.length > 0 ? cfg.telegram.channels.join(', ') : 'не добавлены';
  const cities = cfg.filters.departureCities.length > 0 ? cfg.filters.departureCities.join(', ') : 'любые';
  const chatBinding = cfg.chatId !== null ? String(cfg.chatId) : 'не привязан';

  return [
    '<b>Статус бота</b>',
    `Пользователь Telegram: ${escapeHtml(String(status.authorized ? '✅ подключен' : '❌ не подключен'))}`,
    `Мониторинг: ${escapeHtml(String(status.watching ? '✅ активен' : '❌ не активен'))}`,
    `Привязанный чат: ${escapeHtml(String(chatBinding))}`,
    '',
    '<b>Каналы</b>',
    `${escapeHtml(String(channels))}`,
    `Сессия: ${escapeHtml(String(cfg.telegram.sessionPath))}`,
    '',
    '<b>Фильтры</b>',
    `Цена до: ${escapeHtml(String(cfg.filters.maxPrice ?? 'не задана'))}`,
    `Города вылета: ${escapeHtml(String(cities))}`,
    `Города прилёта: ${escapeHtml(String(cfg.filters.arrivalCities.length > 0 ? cfg.filters.arrivalCities.join(', ') : 'любые'))}`,
    `Ночей: ${escapeHtml(String(cfg.filters.minNights ?? '—'))} — ${escapeHtml(String(cfg.filters.maxNights ?? '—'))}`,
    `Даты: ${escapeHtml(String(cfg.filters.dateFrom ?? '—'))} — ${escapeHtml(String(cfg.filters.dateTo ?? '—'))}`,
    '',
    '<b>LLM</b>',
    `Модель: ${escapeHtml(String(cfg.openRouter.model))}`,
    `Таймаут: ${escapeHtml(String(cfg.openRouter.timeoutMs))} ms`,
    `Повторы: ${escapeHtml(String(cfg.openRouter.maxRetries))}`,
    `Лимит текста: ${escapeHtml(String(cfg.openRouter.maxInputChars))}`,
    `Макс. стоимость: ${escapeHtml(String(cfg.openRouter.maxCostUsd))}`,
  ].join('\n');
};

function commandStatus(cfg: JsonConfig, status: RuntimeStatus): string {
  return formatStatusText(cfg, status).split('\n\n<b>LLM</b>')[0];
}

export const runReloadCommand = async (reloadRuntime: ReloadRuntime): Promise<string> => {
  try {
    await reloadRuntime();
    return '✅ Конфигурация и подписки перезагружены.';
  } catch {
    return '❌ Не удалось перезагрузить конфигурацию.';
  }
};

export const resetFilters = (config: JsonConfig): void => {
  config.filters = {
    departureCities: [],
    arrivalCities: [],
  };
};

export const setupCommands = <C extends Context>(
  bot: Composer<C>,
  getStatus: () => RuntimeStatus,
  getJsonConfig: () => JsonConfig,
  updateJsonConfig: (update: (draft: JsonConfig) => void) => void,
): void => {

  bot.command('help', async (ctx) => {
    await reply(ctx, HELP_TEXT);
  });

  bot.command('status', async (ctx) => {
    const cfg = getJsonConfig();
    const status = getStatus();
    await reply(ctx, commandStatus(cfg, status));
  });

  bot.command('filters', async (ctx) => {
    const f = getJsonConfig().filters;
    const lines = [
      '<b>Фильтры:</b>',
      `Макс. цена: ${escapeHtml(String(f.maxPrice ?? 'не задана'))}`,
      `Города вылета: ${escapeHtml(String(f.departureCities.length > 0 ? f.departureCities.join(', ') : 'любые'))}`,
      `Города прилёта: ${escapeHtml(String(f.arrivalCities.length > 0 ? f.arrivalCities.join(', ') : 'любые'))}`,
      `Ночей: ${escapeHtml(String(f.minNights ?? '—'))} — ${escapeHtml(String(f.maxNights ?? '—'))}`,
      `Даты: ${escapeHtml(String(f.dateFrom ?? '—'))} — ${escapeHtml(String(f.dateTo ?? '—'))}`,
    ];
    await reply(ctx, lines.join('\n'));
  });

  bot.command('setprice', async (ctx) => {
    const args = ctx.match ?? '';
    const price = Number(args);
    if (!args || !Number.isSafeInteger(price) || price <= 0) {
      await reply(ctx, 'Использование: /setprice 50000');
      return;
    }
    updateJsonConfig((d) => { d.filters.maxPrice = price; });
    await reply(ctx, `Макс. цена: ${escapeHtml(String(price))} ₽`);
  });

  bot.command('nights', async (ctx) => {
    const raw = (ctx.match ?? '').trim();
    if (!raw) {
      await reply(
        ctx,
        [
          'Использование:',
          '/nights 5 12 — от 5 до 12 ночей',
          '/nights 7 — ровно 7 ночей',
          '/nights off — убрать ограничение по ночам',
        ].join('\n'),
      );
      return;
    }

    const token = raw.toLowerCase();
    if (token === 'off' || token === 'clear' || token === 'сброс') {
      updateJsonConfig((d) => {
        delete d.filters.minNights;
        delete d.filters.maxNights;
      });
      await reply(ctx, 'Ограничение по ночам снято (любое число ночей).');
      return;
    }

    const parts = raw.split(/\s+/).filter(Boolean);
    if (parts.length === 1) {
      const n = Number(parts[0]);
      if (Number.isNaN(n) || n < 0 || !Number.isInteger(n)) {
        await reply(ctx, 'Укажите целое число ночей, например: /nights 7');
        return;
      }
      updateJsonConfig((d) => {
        d.filters.minNights = n;
        d.filters.maxNights = n;
      });
      await reply(ctx, `Ночей: ровно ${escapeHtml(String(n))}`);
      return;
    }

    if (parts.length === 2) {
      const [min, max] = parts.map(Number);
      if (Number.isNaN(min) || Number.isNaN(max) || min < 0 || max < min || !Number.isInteger(min) || !Number.isInteger(max)) {
        await reply(ctx, 'Некорректные значения. Пример: /nights 5 12');
        return;
      }
      updateJsonConfig((d) => {
        d.filters.minNights = min;
        d.filters.maxNights = max;
      });
      await reply(ctx, `Ночей: ${escapeHtml(String(min))} — ${escapeHtml(String(max))}`);
      return;
    }

    await reply(ctx, 'Слишком много аргументов. Пример: /nights 5 12 или /nights 7');
  });

  bot.command('dates', async (ctx) => {
    const parts = (ctx.match ?? '').split(/\s+/);
    if (parts.length !== 2) {
      await reply(ctx, 'Использование: /dates 2026-03-01 2026-09-01');
      return;
    }
    const [from, to] = parts;
    const dateRegex = /^\d{4}-\d{2}-\d{2}$/;
    if (!dateRegex.test(from) || !dateRegex.test(to)) {
      await reply(ctx, 'Формат дат: YYYY-MM-DD. Пример: /dates 2026-03-01 2026-09-01');
      return;
    }
    if (from > to) {
      await reply(ctx, 'Дата начала должна быть раньше даты конца.');
      return;
    }
    updateJsonConfig((d) => { d.filters.dateFrom = from; d.filters.dateTo = to; });
    await reply(ctx, `Даты: ${escapeHtml(String(from))} — ${escapeHtml(String(to))}`);
  });

  bot.command('addcity', async (ctx) => {
    const args = ctx.match ?? '';
    if (!args) {
      await reply(ctx, 'Использование: /addcity Казань');
      return;
    }
    const cfg = getJsonConfig();
    if (cfg.filters.departureCities.includes(args)) {
      await reply(ctx, `${escapeHtml(String(args))} уже в списке`);
      return;
    }
    updateJsonConfig((d) => { d.filters.departureCities.push(args); });
    await reply(ctx, `Добавлен: ${escapeHtml(String(args))}\nГорода: ${escapeHtml(String(getJsonConfig().filters.departureCities.join(', ')))}`);
  });

  bot.command('rmcity', async (ctx) => {
    const args = ctx.match ?? '';
    if (!args) {
      await reply(ctx, 'Использование: /rmcity Казань');
      return;
    }
    const cfg = getJsonConfig();
    if (!cfg.filters.departureCities.includes(args)) {
      await reply(ctx, `${escapeHtml(String(args))} не найден в списке`);
      return;
    }
    updateJsonConfig((d) => {
      d.filters.departureCities = d.filters.departureCities.filter((c) => c !== args);
    });
    const cities = getJsonConfig().filters.departureCities;
    await reply(ctx, `Удалён: ${escapeHtml(String(args))}\nГорода: ${escapeHtml(String(cities.length > 0 ? cities.join(', ') : 'любые'))}`);
  });

  bot.command('addarrcity', async (ctx) => {
    const args = (ctx.match ?? '').trim();
    if (!args) {
      await reply(ctx, 'Использование: /addarrcity Стамбул');
      return;
    }
    const cfg = getJsonConfig();
    if (cfg.filters.arrivalCities.includes(args)) {
      await reply(ctx, `${escapeHtml(String(args))} уже в списке прилёта`);
      return;
    }
    updateJsonConfig((d) => { d.filters.arrivalCities.push(args); });
    await reply(ctx, `Добавлен прилёт: ${escapeHtml(String(args))}\nГорода прилёта: ${escapeHtml(String(getJsonConfig().filters.arrivalCities.join(', ')))}`);
  });

  bot.command('rmarrcity', async (ctx) => {
    const args = (ctx.match ?? '').trim();
    if (!args) {
      await reply(ctx, 'Использование: /rmarrcity Стамбул');
      return;
    }
    const cfg = getJsonConfig();
    if (!cfg.filters.arrivalCities.includes(args)) {
      await reply(ctx, `${escapeHtml(String(args))} не найден в списке прилёта`);
      return;
    }
    updateJsonConfig((d) => {
      d.filters.arrivalCities = d.filters.arrivalCities.filter((c) => c !== args);
    });
    const cities = getJsonConfig().filters.arrivalCities;
    await reply(ctx, `Удалён прилёт: ${escapeHtml(String(args))}\nГорода прилёта: ${escapeHtml(String(cities.length > 0 ? cities.join(', ') : 'любые'))}`);
  });

  bot.command('channels', async (ctx) => {
    const channels = getJsonConfig().telegram.channels;
    if (channels.length === 0) {
      await reply(ctx, 'Каналы не указаны. Добавьте: /addchannel @channel');
      return;
    }
    await reply(ctx, `<b>Каналы:</b>\n${escapeHtml(String(channels.join('\n')))}`);
  });

  bot.command('addchannel', async (ctx) => {
    const args = ctx.match ?? '';
    if (!args) {
      await reply(ctx, 'Использование: /addchannel @channel');
      return;
    }
    const cfg = getJsonConfig();
    if (cfg.telegram.channels.includes(args)) {
      await reply(ctx, `${escapeHtml(String(args))} уже в списке`);
      return;
    }
    updateJsonConfig((d) => { d.telegram.channels.push(args); });
    await reply(ctx, `Добавлен: ${escapeHtml(String(args))}`);
  });

  bot.command('rmchannel', async (ctx) => {
    const args = ctx.match ?? '';
    if (!args) {
      await reply(ctx, 'Использование: /rmchannel @channel');
      return;
    }
    const cfg = getJsonConfig();
    if (!cfg.telegram.channels.includes(args)) {
      await reply(ctx, `${escapeHtml(String(args))} не найден`);
      return;
    }
    updateJsonConfig((d) => {
      d.telegram.channels = d.telegram.channels.filter((c) => c !== args);
    });
    await reply(ctx, `Удалён: ${escapeHtml(String(args))}`);
  });
};
