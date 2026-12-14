import type { z } from 'zod';
import { record } from './openRouter';

type Schema = z.core.JSONSchema.JSONSchema;
const localKeywords = new Set([
  '$schema', 'title', 'description', 'examples', 'default', 'deprecated', 'readOnly', 'writeOnly',
  'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'minItems', 'maxItems', 'minLength', 'maxLength',
]);

function fieldsOnly(schema: Schema, ...wireKeys: string[]): void {
  if (!Object.keys(schema).every(key => localKeywords.has(key) || wireKeys.includes(key))) {
    throw new Error('Unsupported Cohere schema keyword');
  }
}

function nullableMember(schema: Schema): Schema | undefined {
  if (schema.anyOf?.length !== 2) return undefined;
  const nulls = schema.anyOf.filter(child => child.type === 'null');
  if (nulls.length !== 1) return undefined;
  fieldsOnly(nulls[0], 'type');
  return schema.anyOf.find(child => child.type !== 'null');
}

/** Emit only the Cohere subset used by the approved A and F contracts. */
export function cohereWireSchema(schema: Schema): Schema {
  if (Array.isArray(schema.type)) {
    const member = schema.type.find(type => type !== 'null');
    if (schema.type.length !== 2 || !schema.type.includes('null') || !member) throw new Error('Unsupported Cohere type union');
    return { anyOf: [cohereWireSchema({ ...schema, type: member }), { type: 'null' }] };
  }
  switch (schema.type) {
    case 'object': {
      fieldsOnly(schema, 'type', 'properties', 'required', 'additionalProperties');
      const required = schema.required ?? [];
      const source = schema.properties;
      if (!source || schema.additionalProperties !== false
        || required.some(key => !Object.hasOwn(source, key))) throw new Error('Expected a closed Cohere object');
      const properties = Object.fromEntries(Object.entries(source).map(([key, child]) => {
        if (typeof child === 'boolean') throw new Error('Unsupported Cohere property');
        const wire = cohereWireSchema(child);
        if (required.includes(key)) return [key, wire];
        if (wire.type === 'null' || wire.anyOf) throw new Error('Ambiguous optional nullable property');
        return [key, { anyOf: [wire, { type: 'null' }] }];
      }));
      if (!Object.keys(properties).length) throw new Error('Empty Cohere object');
      return { type: 'object', properties, required: Object.keys(properties), additionalProperties: false };
    }
    case 'array':
      fieldsOnly(schema, 'type', 'items');
      if (!schema.items || typeof schema.items !== 'object' || Array.isArray(schema.items)) throw new Error('Expected typed Cohere array');
      return { type: 'array', items: cohereWireSchema(schema.items) };
    case 'integer':
    case 'string':
      fieldsOnly(schema, 'type', 'const');
      if (schema.const === undefined) return { type: schema.type };
      if (schema.type === 'integer' ? !Number.isSafeInteger(schema.const) : typeof schema.const !== 'string') {
        throw new Error('Unsupported Cohere constant');
      }
      return { type: schema.type, const: schema.const };
    case 'number':
      fieldsOnly(schema, 'type', 'const');
      if (!Number.isSafeInteger(schema.const)) throw new Error('Expected a Cohere numeric literal');
      return { type: 'number', const: schema.const };
    case 'null':
      fieldsOnly(schema, 'type');
      return { type: 'null' };
    case undefined: {
      fieldsOnly(schema, 'anyOf');
      const member = nullableMember(schema);
      if (member?.type === undefined) throw new Error('Unsupported Cohere union');
      return { anyOf: [cohereWireSchema(member), { type: 'null' }] };
    }
    default:
      throw new Error('Unsupported Cohere schema type');
  }
}

/** Decode the same optional-field paths that the projection converted into null sentinels. */
export function decodeCohereOutput(schema: Schema, value: unknown): unknown {
  if (value === null) return value;
  if (Array.isArray(schema.type)) {
    return decodeCohereOutput({ ...schema, type: schema.type.find(type => type !== 'null') }, value);
  }
  if (schema.anyOf) {
    const member = nullableMember(schema);
    return member ? decodeCohereOutput(member, value) : value;
  }
  if (Array.isArray(value) && schema.type === 'array' && schema.items
    && typeof schema.items === 'object' && !Array.isArray(schema.items)) {
    const items = schema.items;
    return value.map(entry => decodeCohereOutput(items, entry));
  }
  const object = record(value);
  if (!object || schema.type !== 'object' || !schema.properties) return value;
  const required = schema.required ?? [];
  const properties = schema.properties;
  return Object.fromEntries(Object.entries(object).flatMap(([key, entry]) => {
    const child = properties[key];
    if (!Object.hasOwn(properties, key) || typeof child === 'boolean') return [[key, entry]];
    if (entry === null && !required.includes(key)) return [];
    return [[key, decodeCohereOutput(child, entry)]];
  }));
}
