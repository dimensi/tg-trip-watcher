import { types } from 'node:util';

export function snapshotRequestData(value: unknown, references: readonly string[], depth = 0): unknown {
  if (value === null || value === undefined || typeof value === 'string' || typeof value === 'boolean'
    || (typeof value === 'number' && Number.isFinite(value))) return value;
  if (typeof value !== 'object' || types.isProxy(value) || depth > 12) throw new Error('Invalid LLM request data');
  const prototype = Object.getPrototypeOf(value);
  const array = depth > 0 && Array.isArray(value);
  if (prototype !== (array ? Array.prototype : Object.prototype) && prototype !== null) {
    throw new Error('Invalid LLM request data prototype');
  }
  const copy: object = array ? [] : Object.create(null) as object;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (Object.getOwnPropertySymbols(descriptors).length) throw new Error('Invalid LLM request data key');
  for (const [key, property] of Object.entries(descriptors)) {
    if (!Object.hasOwn(property, 'value')) throw new Error('Invalid LLM request accessor');
    if (array && key === 'length') continue;
    const field: unknown = property.value;
    const preserved = depth === 0 && references.includes(key);
    if (preserved && types.isProxy(field)) throw new Error('Invalid LLM request reference');
    Object.defineProperty(copy, key, { value: preserved ? field : snapshotRequestData(field, references, depth + 1), enumerable: true });
  }
  if (array) Object.defineProperty(copy, 'length', { value: descriptors.length.value });
  return Object.freeze(copy);
}
