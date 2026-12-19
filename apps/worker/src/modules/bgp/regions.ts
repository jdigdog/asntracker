import type { Asn, Region, WatchedPrefix } from '@routemon/contracts';
import { prefixLength, within } from './cidr';

/**
 * Region mapping. A prefix belongs to a region when:
 *   1. that region's ASN appears in the prefix's AS_PATHs (strongest evidence), or
 *   2. a target address of that region lies inside the prefix.
 * When the evidence names more than one region, or none, the prefix stays unassigned (null).
 */

export type Evidence = 'asn' | 'target' | 'none' | 'ambiguous';

export interface RegionChoice {
  regionId: string | null;
  evidence: Evidence;
}

/** The single region whose ASN is among `asns`; null when none or several match. */
export function regionByAsn(asns: readonly Asn[], regions: readonly Pick<Region, 'id' | 'asn'>[]): RegionChoice {
  const seen = new Set(asns);
  const ids = [...new Set(regions.filter((r) => seen.has(r.asn)).map((r) => r.id))];
  if (ids.length === 1) return { regionId: ids[0]!, evidence: 'asn' };
  return { regionId: null, evidence: ids.length > 1 ? 'ambiguous' : 'none' };
}

/** The single region with a target address inside `prefix`; null when none or several. */
export function regionByTargets(prefix: string, addressesByRegion: ReadonlyMap<string, readonly string[]>): RegionChoice {
  const ids: string[] = [];
  for (const [regionId, addrs] of addressesByRegion) if (addrs.some((a) => within(a, prefix))) ids.push(regionId);
  if (ids.length === 1) return { regionId: ids[0]!, evidence: 'target' };
  return { regionId: null, evidence: ids.length > 1 ? 'ambiguous' : 'none' };
}

/** ASN evidence first, then target evidence. */
export function chooseRegion(
  prefix: string,
  asnsSeen: readonly Asn[],
  regions: readonly Pick<Region, 'id' | 'asn'>[],
  addressesByRegion: ReadonlyMap<string, readonly string[]>,
): RegionChoice {
  const byAsn = regionByAsn(asnsSeen, regions);
  if (byAsn.regionId !== null) return byAsn;
  const byTarget = regionByTargets(prefix, addressesByRegion);
  if (byTarget.regionId !== null) return byTarget;
  return { regionId: null, evidence: byAsn.evidence === 'ambiguous' || byTarget.evidence === 'ambiguous' ? 'ambiguous' : 'none' };
}

/**
 * Region for any prefix seen on the stream: the watched prefix itself, else the most specific
 * watched prefix with a region that contains it. Null means unassigned.
 */
export function regionLookup(watched: readonly Pick<WatchedPrefix, 'prefix' | 'regionId'>[]): (prefix: string) => string | null {
  const exact = new Map(watched.map((w) => [w.prefix, w.regionId]));
  const assigned = watched
    .filter((w) => w.regionId !== null)
    .map((w) => ({ ...w, len: prefixLength(w.prefix) }))
    .sort((a, b) => b.len - a.len);
  const cache = new Map<string, string | null>();
  return (prefix) => {
    if (exact.has(prefix)) return exact.get(prefix) ?? null;
    let hit = cache.get(prefix);
    if (hit === undefined) {
      hit = assigned.find((w) => within(prefix, w.prefix))?.regionId ?? null;
      if (cache.size > 10_000) cache.clear();
      cache.set(prefix, hit);
    }
    return hit;
  };
}
