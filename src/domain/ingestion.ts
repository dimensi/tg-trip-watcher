import { z } from 'zod';
import { id, instant, count, positiveCount, link } from './common';

const decimalId = z.string().regex(/^(?:0|[1-9]\d*)$/);
export const SourcePostIdSchema = z.strictObject({
  source: z.string().regex(/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/),
  peerId: z.string().regex(/^(?:0|-?[1-9]\d*)$/),
  messageId: decimalId,
});
export type SourcePostId = z.infer<typeof SourcePostIdSchema>;

export const SourceRevisionSchema = z.strictObject({
  post: SourcePostIdSchema,
  contentHash: z.string().regex(/^[0-9a-f]{64}$/),
  editedAt: instant.optional(),
  // Sequence and domain travel together across all transport paths.
  editSequence: decimalId.optional(),
  sequenceDomain: id.optional(),
}).refine(({ editSequence, sequenceDomain }) => (editSequence === undefined) === (sequenceDomain === undefined),
'Sequence requires its source ordering domain');
export type SourceRevision = z.infer<typeof SourceRevisionSchema>;

export function sourceRevisionKey({ post, contentHash, editedAt, editSequence, sequenceDomain }: SourceRevision): string {
  return JSON.stringify([post.source, post.peerId, post.messageId, contentHash,
    sequenceDomain ?? null, editSequence ?? null, editedAt ? Date.parse(editedAt) : null]);
}

export type RevisionOrder =
  | { status: 'ordered'; revisions: readonly SourceRevision[] }
  | { status: 'requires-reconciliation'; reason: 'different-posts' | 'mixed-metadata' | 'conflicting-revisions' };

/** Assess the full known revision set for one post before selecting an ordering policy. */
export function orderSourceRevisions(revisions: readonly SourceRevision[]): RevisionOrder {
  const unique = [...new Map(revisions.map((revision) => [sourceRevisionKey(revision), revision])).values()];
  const postKeys = new Set(unique.map(({ post }) => JSON.stringify([post.source, post.peerId, post.messageId])));
  if (postKeys.size > 1) return { status: 'requires-reconciliation', reason: 'different-posts' };

  const edits = unique.filter(({ editedAt, editSequence }) => editedAt !== undefined || editSequence !== undefined);
  const domains = new Set(edits.map(({ sequenceDomain }) => sequenceDomain));
  if (domains.size > 1) return { status: 'requires-reconciliation', reason: 'mixed-metadata' };
  // Once the whole set agrees on a domain, originals precede every edit.
  const rank = ({ editSequence, editedAt }: SourceRevision): bigint | null =>
    editSequence !== undefined ? BigInt(editSequence) : editedAt ? BigInt(Date.parse(editedAt)) : null;
  const ranked = unique.map((revision) => ({ revision, rank: rank(revision) }));
  if (new Set(ranked.map(({ rank }) => rank)).size !== ranked.length) {
    return { status: 'requires-reconciliation', reason: 'conflicting-revisions' };
  }
  ranked.sort((a, b) => {
    if (a.rank === b.rank) return 0;
    return a.rank === null || (b.rank !== null && a.rank < b.rank) ? -1 : 1;
  });
  return { status: 'ordered', revisions: ranked.map(({ revision }) => revision) };
}

export const Utf16SpanSchema = z.strictObject({
  start: count,
  end: positiveCount,
}).refine(({ start, end }) => start < end);

export function isUtf16Span(text: string, span: z.infer<typeof Utf16SpanSchema>): boolean {
  const splitsPair = (offset: number) => /[\uD800-\uDBFF]/.test(text.charAt(offset - 1))
    && /[\uDC00-\uDFFF]/.test(text.charAt(offset));
  return Utf16SpanSchema.safeParse(span).success && span.end <= text.length
    && !splitsPair(span.start) && !splitsPair(span.end);
}

export const StructuredFactKeySchema = z.string().max(80).regex(/^[a-zA-Z][a-zA-Z0-9]*(?:\.[a-zA-Z0-9]+)*$/);
const structuredFacts = z.record(StructuredFactKeySchema, z.union([z.string().max(256), z.number(), z.boolean()]))
  .refine((facts) => Object.keys(facts).length <= 64, 'At most 64 adapter-approved scalar facts').readonly();

export const RawSourceMessageSchema = z.strictObject({
  revision: SourceRevisionSchema,
  postedAt: instant,
  observedAt: instant,
  text: z.string().optional(),
  caption: z.string().optional(),
  structuredFacts: structuredFacts.optional(),
  entities: z.array(z.strictObject({
    field: z.enum(['text', 'caption']),
    kind: id,
    span: Utf16SpanSchema,
    url: link.optional(),
  })),
  albumId: id.optional(),
  links: z.array(link),
}).superRefine((message, ctx) => {
  if (message.revision.editedAt && Date.parse(message.revision.editedAt) < Date.parse(message.postedAt)) {
    ctx.addIssue({ code: 'custom', path: ['revision', 'editedAt'], message: 'Edit precedes posting' });
  }
  message.entities.forEach(({ field, span }, index) => {
    if (!isUtf16Span(message[field] ?? '', span)) {
      ctx.addIssue({ code: 'custom', path: ['entities', index, 'span'], message: 'Invalid UTF-16 span' });
    }
  });
});
export type RawSourceMessage = z.infer<typeof RawSourceMessageSchema>;

const cursor = id.nullable();
export const HistoryPageSchema = z.discriminatedUnion('complete', [
  z.strictObject({ messages: z.array(RawSourceMessageSchema), nextCursor: id, complete: z.literal(false) }),
  z.strictObject({ messages: z.array(RawSourceMessageSchema), nextCursor: cursor, complete: z.literal(true) }),
]);
export type HistoryPage = z.infer<typeof HistoryPageSchema>;

export const HistoryCommitSchema = z.strictObject({
  streamId: id,
  expectedCursor: cursor,
  fenceToken: id,
  page: HistoryPageSchema,
}).refine(({ expectedCursor, page }) => page.complete || page.nextCursor !== expectedCursor, {
  path: ['page', 'nextCursor'], message: 'An incomplete page must advance the cursor',
});
export type HistoryCommit = z.infer<typeof HistoryCommitSchema>;

export function canCommitHistory(
  current: { streamId: string; cursor: string | null; fenceToken: string; complete: boolean },
  commit: Pick<HistoryCommit, 'streamId' | 'expectedCursor' | 'fenceToken'>,
): boolean {
  return current.streamId === commit.streamId && !current.complete
    && current.cursor === commit.expectedCursor && current.fenceToken === commit.fenceToken;
}

export interface SourceAdapter {
  live(signal: AbortSignal): AsyncIterable<RawSourceMessage>;
  history(cursor: string | null, signal: AbortSignal): Promise<HistoryPage>;
}
