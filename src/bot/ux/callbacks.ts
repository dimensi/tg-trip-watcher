import { InlineKeyboard } from 'grammy';

export const botUxCallbackPrefix = 'fux:';
const tokenPattern = /^[A-Za-z0-9_-]{22}$/;

export function buildBotUxCallbackData(token: string): string {
  if (!tokenPattern.test(token)) throw new RangeError('Invalid bot UX callback token');
  return botUxCallbackPrefix + token;
}

export function parseBotUxCallbackData(data: string): string | null {
  if (!data.startsWith(botUxCallbackPrefix)) return null;
  const token = data.slice(botUxCallbackPrefix.length);
  return tokenPattern.test(token) ? token : null;
}

export type BotUxButton = readonly [label: string, token: string];

export function buildBotUxKeyboard(rows: readonly (readonly BotUxButton[])[]): InlineKeyboard {
  return new InlineKeyboard(rows.filter((row) => row.length > 0).map((row) =>
    row.map(([label, token]) => InlineKeyboard.text(label, buildBotUxCallbackData(token)))));
}
