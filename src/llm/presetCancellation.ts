import { addAbortListener } from 'node:events';
import { types } from 'node:util';

const nativeAborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted')!.get!;
const cancellationFields = ['aborted', 'reason', 'addEventListener', 'removeEventListener', 'dispatchEvent'];

/** Validate the public surface before Node subscribes, then read its native abort state. */
export function presetSignalAborted(signal: AbortSignal): boolean {
  if (types.isProxy(signal) || Object.getPrototypeOf(signal) !== AbortSignal.prototype
    || cancellationFields.some(key => Object.hasOwn(signal, key))) {
    throw new TypeError('Invalid preset abort signal');
  }
  return nativeAborted.call(signal) === true;
}

/** Enroll while the source is genuine. Node propagates abort state to its private dependent. */
export function followPresetSignal(source: AbortSignal) {
  const controller = new AbortController();
  const trip = () => controller.abort();
  const dependent = presetSignalAborted(source) ? undefined : AbortSignal.any([source]);
  // Relay from the private dependent so subsequent AbortSignal.any calls never flatten
  // our composite back onto caller-owned signals and read their public state.
  const subscription = dependent && !dependent.aborted ? addAbortListener(dependent, trip) : undefined;
  if (!subscription) trip();
  return {
    signal: controller.signal,
    dispose() {
      subscription?.[Symbol.dispose]();
    },
  };
}
