import { asHash, type Asn, type AsnNameLookup, type Hop, type OriginLookup, type Path, type Repositories } from '@routemon/contracts';

/**
 * Hop enrichment: each answered hop gets the origin ASN of its address as routed at
 * measurement time, plus the ASN's name. Silent hops are left alone: they form an unresolved
 * segment (see segments.ts) and are skipped by as_hash.
 *
 * The lookups are the only network-facing dependency of this module and sit behind
 * HopEnricher, so tests use a table-driven fake.
 */
export interface HopEnricher {
  enrich(hops: readonly Hop[], at: string): Promise<Hop[]>;
}

/** Bounded insertion-order cache; the oldest entry goes first. */
export class BoundedCache<K, V> {
  private readonly map = new Map<K, V>();
  constructor(private readonly capacity: number) {}
  get size() {
    return this.map.size;
  }
  has(key: K) {
    return this.map.has(key);
  }
  get(key: K): V | undefined {
    return this.map.get(key);
  }
  set(key: K, value: V) {
    if (this.map.has(key)) this.map.delete(key);
    else if (this.map.size >= this.capacity) this.map.delete(this.map.keys().next().value as K);
    this.map.set(key, value);
  }
}

export interface EnricherOptions {
  /** Entries kept per cache (origins and names). */
  cacheSize?: number;
}

/** Cache sizes bound isolate memory only; they do not change results. */
const DEFAULT_CACHE_SIZE = 20_000;

/**
 * Caches lookups for the life of the isolate. Origin answers are keyed by address and
 * measurement time (every sample of a round shares that time), names by ASN. In-flight
 * lookups are shared, so a batch asks once per key.
 */
export function createHopEnricher(origins: OriginLookup, names: AsnNameLookup | null, options: EnricherOptions = {}): HopEnricher & {
  stats(): { originLookups: number; nameLookups: number };
} {
  const size = options.cacheSize ?? DEFAULT_CACHE_SIZE;
  const originCache = new BoundedCache<string, Promise<Asn | null>>(size);
  const nameCache = new BoundedCache<Asn, Promise<string | null>>(size);
  let originLookups = 0;
  let nameLookups = 0;

  const originAt = (address: string, at: string) => {
    const key = `${address}@${at}`;
    let p = originCache.get(key);
    if (!p) {
      originLookups += 1;
      p = origins.originAt(address, at).catch(() => null);
      originCache.set(key, p);
    }
    return p;
  };
  const nameOf = (asn: Asn) => {
    if (!names) return Promise.resolve(null);
    let p = nameCache.get(asn);
    if (!p) {
      nameLookups += 1;
      p = names.name(asn).catch(() => null);
      nameCache.set(asn, p);
    }
    return p;
  };

  return {
    async enrich(hops, at) {
      return Promise.all(
        hops.map(async (h) => {
          if (!h.answered || !h.address) return { ...h };
          const asn = (await originAt(h.address, at)) ?? h.asn;
          const asnName = asn === null ? null : ((await nameOf(asn)) ?? (asn === h.asn ? h.asnName : null));
          return { ...h, asn, asnName };
        }),
      );
    },
    stats: () => ({ originLookups, nameLookups }),
  };
}

export interface EnrichmentResult {
  /** The path the sample points at after enrichment. */
  path: Path;
  /** True when enrichment found different hop ASNs and the sample was re-pointed. */
  repointed: boolean;
}

/**
 * Enriches the path of one sample at its measurement time.
 * - Same as_hash: annotations only (names), written once per path.
 * - Different as_hash: as_hash is fixed at insert, so the enriched hops become their own path
 *   row (de-duplicated on ip_hash + as_hash) and the sample is re-pointed at it.
 */
export async function enrichSamplePath(
  repos: Pick<Repositories, 'paths' | 'samples'>,
  enricher: HopEnricher,
  sample: { id: number; measuredAt: string },
  path: Path,
  now: string,
): Promise<EnrichmentResult> {
  const hops = await enricher.enrich(path.hops, sample.measuredAt);
  const hash = await asHash(hops);
  if (hash === path.asHash) {
    if (path.enrichedAt === null) {
      await repos.paths.setEnrichment(path.id, hops, now);
      return { path: { ...path, hops, enrichedAt: now }, repointed: false };
    }
    return { path, repointed: false };
  }
  const input = { ipHash: path.ipHash, asHash: hash, hops, hopCount: hops.length, firstSeenAt: sample.measuredAt, enrichedAt: now };
  const inserted = await repos.paths.insertIfAbsent(input);
  await repos.samples.setPath(sample.id, inserted.id);
  return { path: { id: inserted.id, ...input }, repointed: true };
}
