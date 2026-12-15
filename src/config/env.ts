const required = (name: string): string => {
  const value = process.env[name];
  if (!value?.trim()) throw new Error(`Missing required environment variable: ${name}`);
  return value;
};

const positiveId = (raw: string | undefined): number | null => {
  if (!raw || !/^[1-9]\d*$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : null;
};

export const getTelegramOwnerUserId = (): number | null =>
  positiveId(process.env.TELEGRAM_OWNER_USER_ID);

export const envConfig = {
  get telegramApiId(): number {
    const value = positiveId(required('TELEGRAM_API_ID'));
    if (value === null) throw new Error('TELEGRAM_API_ID must be a positive safe integer');
    return value;
  },
  get telegramApiHash(): string { return required('TELEGRAM_API_HASH'); },
  get botToken(): string { return required('BOT_TOKEN'); },
  get openRouterApiKey(): string { return required('OPENROUTER_API_KEY'); },
};
