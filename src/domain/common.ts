import { z } from 'zod';

export const id = z.string().min(1);
export const comparableId = id.refine((value) => value === value.trim()
  && !/^(?:unknown|unresolved|unspecified|placeholder|n[\s./_-]*a|null|undefined|none|tbd|[-?]+)$/i.test(value),
'Use a resolved normalized identifier');
export const geoId = comparableId;
export const ResolvedCanonicalIdSchema = z.strictObject({
  kind: z.literal('resolved'),
  id: comparableId.refine((value) => !/[*?]/.test(value)
    && value.split(/[:/.]/).every((part) => comparableId.safeParse(part).success
      && !/^(?:any|all|wildcard|generic)$/i.test(part))),
});
// Storage and lease comparisons use millisecond precision.
export const instant = z.iso.datetime({ offset: true }).refine(
  (value) => !/\.\d{4,}/.test(value),
  'Use at most millisecond precision',
);
export const date = z.iso.date();
export const count = z.number().int().nonnegative();
export const positiveCount = z.number().int().positive();
export const link = z.url({ protocol: /^https?$/ });
