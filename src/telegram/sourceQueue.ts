/** One consumer, bounded pending work. Wakeups are coalesced. */
export class SourceWakeup {
  private notify?: () => void;

  wake(): void {
    this.notify?.();
  }

  wait(signal: AbortSignal, delay?: number): Promise<void> {
    if (signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', finish);
        this.notify = undefined;
        resolve();
      };
      const timer = delay === undefined ? undefined : setTimeout(finish, delay);
      this.notify = finish;
      signal.addEventListener('abort', finish, { once: true });
    });
  }
}
