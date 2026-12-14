import { createLogger } from '../logging/logger';
import { envConfig, getJsonConfig } from '../config';
import type { ParsedTour, RawMessageContext } from '../types/tour';
import { formatLegacyTour } from './presentation';
import { deliverTelegramMessage, type TelegramSendMethod } from './transport';

const logger = createLogger('telegram-notifier');

const sendConfiguredMessage: TelegramSendMethod = async (request, signal) => {
  const response = await fetch(`https://api.telegram.org/bot${envConfig.botToken}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(request),
    redirect: 'error',
    signal,
  });
  return { httpStatus: response.status, body: await response.json().catch(() => undefined) };
};

export class TelegramNotifier {
  public constructor(private readonly send: TelegramSendMethod = sendConfiguredMessage) {}

  public async sendTour(tour: ParsedTour, source?: RawMessageContext): Promise<void> {
    const chatId = getJsonConfig()?.chatId;
    // TourService treats a fulfilled void as sent. Cutover must settle only verified receipts.
    if (!chatId) {
      logger.warn('Cannot send notification: chatId not set. Send /start to the bot.');
      return;
    }
    const outcome = await deliverTelegramMessage(chatId, formatLegacyTour(tour, source), this.send);
    if (outcome.status !== 'receipt') {
      throw new Error(outcome.reason);
    }

    logger.info('Tour notification sent');
  }
}
