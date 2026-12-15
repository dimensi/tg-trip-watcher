export interface SourceHttpOptions {
  fetch?: typeof fetch;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  attempts?: number;
}

export type SourceRequestAdmission = (signal: AbortSignal) => void | Promise<void>;

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

class SourceHttpError extends Error {
  constructor(message: string, readonly retryable: boolean, readonly retryMs = 0) {
    super(message);
  }
}

export function sourceHttp(options: SourceHttpOptions) {
  const { fetch: request = globalThis.fetch, now = () => new Date(), sleep = delay,
    timeoutMs = 8_000, attempts = 3 } = options;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000
    || !Number.isInteger(attempts) || attempts < 1 || attempts > 4) {
    throw new Error('Invalid source HTTP policy');
  }

  async function get<T>(url: URL, read: (response: Response) => Promise<T>,
    admit?: SourceRequestAdmission, countDispatch?: () => void): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      const controller = new AbortController();
      const deadline = performance.now() + timeoutMs;
      let dispatched = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeoutError = () => new SourceHttpError(
        dispatched ? 'Source request timed out' : 'Source admission timed out', dispatched);
      const checkDeadline = () => {
        if (controller.signal.aborted || performance.now() >= deadline) {
          controller.abort();
          throw timeoutError();
        }
      };
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(timeoutError());
          controller.abort();
        }, timeoutMs);
      });
      const work = async () => {
        checkDeadline();
        try {
          if (admit) await admit(controller.signal);
        } finally {
          checkDeadline();
        }
        countDispatch?.();
        checkDeadline();
        dispatched = true;
        let response: Response | undefined;
        let accepted = false;
        try {
          try {
            response = await request(url, {
              signal: controller.signal, redirect: 'error', credentials: 'omit',
              headers: { 'Cache-Control': 'no-cache, no-store' },
            });
          } catch {
            checkDeadline();
            throw new SourceHttpError('Source transport failed', true);
          }
          checkDeadline();
          if (!response.ok) {
            const retryAfter = response.headers.get('retry-after');
            const retryMs = retryAfter === null ? 0 : /^\d+$/.test(retryAfter)
              ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - now().getTime();
            throw new SourceHttpError(`Source HTTP ${response.status}`,
              [408, 429, 500, 502, 503, 504].includes(response.status), retryMs || 0);
          }
          let value: T;
          try {
            value = await read(response);
          } catch {
            checkDeadline();
            throw new SourceHttpError('Invalid source response body', false);
          }
          checkDeadline();
          accepted = true;
          return value;
        } finally {
          if (!accepted) {
            // Abort also releases a native fetch body while its reader holds a lock.
            controller.abort();
            void response?.body?.cancel().catch(() => {});
          }
        }
      };
      try {
        return await Promise.race([work(), timeout]);
      } catch (error) {
        if (!(error instanceof SourceHttpError) || !error.retryable || attempt >= attempts
          || error.retryMs > 10_000) throw error;
        clearTimeout(timer);
        await sleep(Math.max(250 * 2 ** (attempt - 1), error.retryMs));
      } finally {
        clearTimeout(timer);
      }
    }
  }
  return { get, now };
}
