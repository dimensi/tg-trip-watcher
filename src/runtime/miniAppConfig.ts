export interface MiniAppConfig { url: string; port: number; menu: boolean }

export function readMiniAppConfig(env: NodeJS.ProcessEnv): MiniAppConfig | undefined {
  if (!env.TRIP_MINI_APP_URL) return;
  const url = new URL(env.TRIP_MINI_APP_URL);
  const port = Number(env.TRIP_MINI_APP_PORT ?? 3000);
  if (url.protocol !== 'https:' || url.href !== url.origin + '/' || port < 1024 || port > 65535 || !Number.isInteger(port)) {
    throw new Error('Invalid Mini App configuration');
  }
  return { url: url.href, port, menu: env.TRIP_MINI_APP_MENU === '1' };
}
