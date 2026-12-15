import { orderSourceRevisions, sourceRevisionKey, type RawSourceMessage } from '../../domain';
import type { VerifiedObservation } from './evidence';

export function postKey({ revision: { post } }: RawSourceMessage): string {
  return JSON.stringify([post.source, post.peerId, post.messageId]);
}

export function publicationTime({ revision, postedAt }: RawSourceMessage): number | undefined {
  if (revision.editedAt) return Date.parse(revision.editedAt);
  return revision.editSequence === undefined ? Date.parse(postedAt) : undefined;
}

export function revisionTimeline(raws: readonly RawSourceMessage[]) {
  if (raws.length === 0) return undefined;
  const byRevision = new Map<string, RawSourceMessage>();
  for (const raw of raws) {
    const key = sourceRevisionKey(raw.revision);
    const previous = byRevision.get(key);
    if (previous && publicationTime(previous) !== publicationTime(raw)) return undefined;
    if (!previous || Date.parse(raw.observedAt) < Date.parse(previous.observedAt)) byRevision.set(key, raw);
  }
  const order = orderSourceRevisions([...byRevision.values()].map(({ revision }) => revision));
  if (order.status !== 'ordered') return undefined;
  const ranks = new Map(order.revisions.map((revision, i) => [sourceRevisionKey(revision), i]));
  const ordered = order.revisions.map((revision) => byRevision.get(sourceRevisionKey(revision))!);
  return { ordered, rank: (raw: RawSourceMessage) => ranks.get(sourceRevisionKey(raw.revision))! };
}

export function knownRawByPost(entries: readonly VerifiedObservation[], asOf: number) {
  const result = new Map<string, RawSourceMessage[]>();
  for (const { revisions } of entries) {
    for (const raw of revisions) {
      if (Date.parse(raw.observedAt) > asOf) continue;
      const key = postKey(raw);
      const group = result.get(key) ?? [];
      group.push(raw);
      result.set(key, group);
    }
  }
  return result;
}

export interface EventPosition {
  primary: RawSourceMessage;
  material: readonly RawSourceMessage[];
  snapshot: readonly RawSourceMessage[];
}

export function eventChronology(entries: readonly VerifiedObservation[], asOf: number) {
  const known = knownRawByPost(entries, asOf);
  const rawByRevision = new Map<string, RawSourceMessage>();
  for (const raws of known.values()) {
    for (const raw of raws) {
      const key = sourceRevisionKey(raw.revision);
      const previous = rawByRevision.get(key);
      if (!previous || Date.parse(raw.observedAt) < Date.parse(previous.observedAt)) rawByRevision.set(key, raw);
    }
  }
  const orders = new Map<string, ReturnType<typeof revisionTimeline>>();
  const originals = new Map<string, VerifiedObservation[]>();
  for (const entry of entries) {
    if (!entry.localEvent || entry.syndicatedEvent) continue;
    const group = originals.get(entry.localEvent) ?? [];
    group.push(entry);
    originals.set(entry.localEvent, group);
  }
  function order(key: string) {
    if (!orders.has(key)) orders.set(key, revisionTimeline(known.get(key) ?? []));
    return orders.get(key);
  }
  function local(entry: VerifiedObservation): EventPosition {
    return { primary: entry.primary, material: entry.materialRevisions(), snapshot: entry.snapshot };
  }
  function resolve(entry: VerifiedObservation): EventPosition | undefined {
    if (!entry.origin) {
      const matches = entry.localEvent ? originals.get(entry.localEvent) ?? [] : [];
      const material = new Map(entry.materialRevisions().map((raw) => [sourceRevisionKey(raw.revision), raw]));
      for (const peer of matches) {
        if (peer.publishedVersionKey !== entry.publishedVersionKey) continue;
        for (const raw of peer.materialRevisions()) material.set(sourceRevisionKey(raw.revision), raw);
      }
      return { primary: entry.primary, material: [...material.values()], snapshot: entry.snapshot };
    }
    if (!entry.syndicatedEvent) return undefined;
    const matches = originals.get(entry.syndicatedEvent)?.filter((other) =>
      entry.publishedVersionKey === other.publishedVersionKey) ?? [];
    const origin = entry.origin;
    const refs = origin.snapshotRevisions ?? matches[0]?.snapshot.map(({ revision }) => revision);
    const materialRefs = [...(origin.materialRevisions ?? []), ...matches.flatMap((match) => match.materialRevisions()
      .map(({ revision }) => revision))];
    if (!refs || !materialRefs.length) return undefined;
    const keys = new Set(refs.map(sourceRevisionKey));
    const primaryKey = sourceRevisionKey(origin.primary);
    if (!keys.has(primaryKey) || ![...materialRefs, ...origin.priceRevisions].every((ref) => keys.has(sourceRevisionKey(ref)))) {
      return undefined;
    }
    const snapshot: RawSourceMessage[] = [];
    for (const key of keys) {
      const raw = rawByRevision.get(key);
      if (!raw || Date.parse(raw.observedAt) > entry.at) return undefined;
      snapshot.push(raw);
    }
    const primary = rawByRevision.get(primaryKey)!;
    const postIds = new Set(snapshot.map(postKey));
    if (postIds.size !== snapshot.length || snapshot.some((raw) => raw !== primary
      && (!primary.albumId || raw.albumId !== primary.albumId
        || raw.revision.post.source !== primary.revision.post.source
        || raw.revision.post.peerId !== primary.revision.post.peerId))) return undefined;
    const materialKeys = new Set([primaryKey, ...[...materialRefs, ...origin.priceRevisions].map(sourceRevisionKey)]);
    return { primary, snapshot, material: snapshot.filter(({ revision }) => materialKeys.has(sourceRevisionKey(revision))) };
  }
  function valid(position: EventPosition) {
    return position.material.every((raw) => Boolean(order(postKey(raw))));
  }
  function head(position: EventPosition) {
    return position.material.every((raw) => {
      const timeline = order(postKey(raw));
      return timeline && timeline.rank(raw) === timeline.ordered.length - 1;
    });
  }
  function time(position: EventPosition): number | undefined {
    let latest = -Infinity;
    for (const raw of position.material) {
      const timeline = order(postKey(raw));
      if (!timeline) return undefined;
      let previous = -Infinity;
      for (const revision of timeline.ordered) {
        const stamp = publicationTime(revision);
        if (stamp === undefined) continue;
        if (stamp < previous) return undefined;
        previous = stamp;
      }
      const stamp = publicationTime(raw);
      if (stamp === undefined) return undefined;
      latest = Math.max(latest, stamp);
    }
    return latest;
  }
  function compare(a: EventPosition, b: EventPosition): number | undefined {
    const key = postKey(a.primary);
    if (key !== postKey(b.primary)) {
      const left = time(a);
      const right = time(b);
      return left === undefined || right === undefined || left === right ? undefined : Math.sign(left - right);
    }
    const lineage = order(key);
    if (!lineage) return undefined;
    const primary = Math.sign(lineage.rank(a.primary) - lineage.rank(b.primary));
    const active = new Set([...a.material, ...b.material].map(postKey));
    const peers = new Map(b.snapshot.map((raw) => [postKey(raw), raw]));
    let direction = primary;
    for (const raw of a.snapshot) {
      const key = postKey(raw);
      if (key === postKey(a.primary) || !active.has(key)) continue;
      const other = peers.get(key);
      const timeline = order(key);
      if (!other) {
        if (!primary) return undefined;
        continue;
      }
      if (!timeline) return undefined;
      active.delete(key);
      const next = Math.sign(timeline.rank(raw) - timeline.rank(other));
      if (next && direction && next !== direction) return undefined;
      if (next) direction = next;
    }
    active.delete(postKey(a.primary));
    return active.size && !primary ? undefined : direction;
  }
  /** Unpriced newer material can invalidate a predecessor across linked source posts. */
  function maySupersede(position: EventPosition, current: EventPosition, actual: EventPosition): boolean {
    const currentTime = time(current);
    return position.material.some((raw) => {
      const timeline = order(postKey(raw));
      const latest = timeline?.ordered.at(-1);
      if (!timeline || !latest || timeline.rank(latest) === timeline.rank(raw)) return false;
      // The current event already establishes its own material source heads.
      if ([...current.material, ...actual.material].some((member) => postKey(member) === postKey(raw))) return false;
      const headTime = time({ primary: latest, material: [latest], snapshot: [latest] });
      return headTime === undefined || currentTime === undefined || headTime >= currentTime;
    });
  }
  function originIntegrity(entry: VerifiedObservation, origin: EventPosition): readonly RawSourceMessage[] | undefined {
    if (!entry.origin) return [];
    const matches = entry.syndicatedEvent ? originals.get(entry.syndicatedEvent) ?? [] : [];
    const refs = [...(entry.origin.integrityRevisions ?? []), ...matches
      .filter((match) => match.publishedVersionKey === entry.publishedVersionKey)
      .flatMap((match) => match.integrityRevisions().map(({ revision }) => revision))];
    const snapshot = new Map(origin.snapshot.map((raw) => [sourceRevisionKey(raw.revision), raw]));
    const dependencies: RawSourceMessage[] = [];
    for (const ref of refs) {
      const raw = snapshot.get(sourceRevisionKey(ref));
      if (!raw) return undefined;
      dependencies.push(raw);
    }
    return dependencies;
  }
  function positions(entry: VerifiedObservation) {
    const actual = local(entry);
    const canonical = resolve(entry);
    return canonical && valid(actual) && valid(canonical) ? { actual, canonical } : undefined;
  }
  function position(entry: VerifiedObservation): EventPosition | undefined {
    return positions(entry)?.canonical;
  }
  function recognize(entry: VerifiedObservation) {
    const event = positions(entry);
    if (!event) return undefined;
    const { actual, canonical } = event;
    const originDependencies = originIntegrity(entry, canonical);
    if (!originDependencies) return undefined;
    const integrity = [...entry.integrityRevisions(), ...originDependencies];
    const lineages = [];
    for (const raw of integrity) {
      const timeline = order(postKey(raw));
      if (!timeline) return undefined;
      lineages.push({ raw, timeline });
    }
    const stale = lineages.some(({ raw, timeline }) => timeline.ordered.slice(timeline.rank(raw) + 1)
      .some((next) => Date.parse(next.observedAt) <= entry.at));
    return { actual, canonical, stale };
  }
  function staleIntegrity(entry: VerifiedObservation): boolean {
    return recognize(entry)?.stale === true;
  }
  function prove(entry: VerifiedObservation, current = false): EventPosition | undefined {
    const event = recognize(entry);
    if (!event || event.stale) return undefined;
    if (current && (!head(event.actual) || !head(event.canonical))) return undefined;
    return event.canonical;
  }
  function sameMaterialEvent(a: VerifiedObservation, b: VerifiedObservation): boolean {
    // A stale scope proof cannot refresh a price, but does not erase an authenticated replay.
    const left = recognize(a)?.canonical;
    const right = recognize(b)?.canonical;
    if (!left || !right || sourceRevisionKey(left.primary.revision) !== sourceRevisionKey(right.primary.revision)) {
      return false;
    }
    // Either claim can identify a material post. Both snapshots must substantiate the same revision there.
    const materialPosts = new Set([...left.material, ...right.material].map(postKey));
    const revisions = (event: EventPosition) => new Map(event.snapshot.map((raw) =>
      [postKey(raw), sourceRevisionKey(raw.revision)]));
    const leftRevisions = revisions(left);
    const rightRevisions = revisions(right);
    return [...materialPosts].every((post) => leftRevisions.has(post)
      && leftRevisions.get(post) === rightRevisions.get(post));
  }
  return { local, valid, position, prove, staleIntegrity, sameMaterialEvent, time, compare, maySupersede };
}
