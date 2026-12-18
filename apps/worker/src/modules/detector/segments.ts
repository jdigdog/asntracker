import type { Hop } from '@routemon/contracts';

/**
 * Unanswered hops. A run of silent hops is one unresolved segment: routers that do not answer
 * probes (common inside cloud networks right before the destination). It says nothing about
 * loss, and the hops are skipped when hashing the AS path.
 */
export interface UnresolvedSegment {
  fromTtl: number;
  toTtl: number;
  hops: number;
  /** True when only silent hops lie between the segment and the final hop. */
  nearDestination: boolean;
}

export function unresolvedSegments(hops: readonly Hop[]): UnresolvedSegment[] {
  const sorted = [...hops].sort((a, b) => a.ttl - b.ttl);
  const out: UnresolvedSegment[] = [];
  let start: Hop | null = null;
  let prev: Hop | null = null;
  const flush = (end: Hop) => {
    out.push({ fromTtl: start!.ttl, toTtl: end.ttl, hops: end.ttl - start!.ttl + 1, nearDestination: false });
    start = null;
  };
  for (const h of sorted) {
    if (!h.answered) {
      start ??= h;
    } else if (start && prev) {
      flush(prev);
    }
    prev = h;
  }
  if (start && prev) flush(prev);
  const last = sorted[sorted.length - 1];
  if (out.length > 0 && last) {
    const tail = out[out.length - 1]!;
    // The run ends at the final hop (target silent) or right before it.
    tail.nearDestination = tail.toTtl >= last.ttl - 1;
  }
  return out;
}
