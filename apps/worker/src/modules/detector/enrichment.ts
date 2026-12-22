import { LookupFailedError, asHash, type Asn, type AsnNameLookup, type Hop, type LookupBudget, type OriginLookup, type Path, type Repositories } from '@routemon/contracts';

/**
 * Hop enrichment: each answered hop gets the origin ASN of its address as routed at
 * measurement time, plus the ASN's name. Silent hops are left alone: they form an unresolved
 * segment (see segments.ts) and are skipped by as_hash.
 *
 * The lookups are the only network-facing dependency of this module and sit behind
 * HopEnricher, so tests use a table-driven fake.
 */
export interface HopEnricher {
  /**
   * Enriched copies of the hops at measurement time. Throws LookupFailedError when an origin
   * could not be looked up for an answered hop: a partly enriched path would mix lookup ASNs
   * with probe ASNs, so callers keep the probe path instead. A failed name lookup only drops
   * the name.
   */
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
  delete(key: K) {
    this.map.delete(key);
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
  /**
   * Network lookup budgets: `origins` for origin lookups, `names` for name lookups. Separate,
   * so names never use up what origins need.
   */
  budgets?: { origins?: LookupBudget; names?: LookupBudget };
}

/** Cache sizes bound memory only; they do not change results. */
const DEFAULT_CACHE_SIZE = 20_000;

/**
 * Caches answers for the life of the enricher (the runtime builds one per batch, see
 * runtime.ts). Origin answers are keyed by address and measurement time (every sample of a
 * round shares that time), names by ASN. In-flight lookups are shared, so a batch asks once per
 * key. Failures are never cached: a rejected lookup is dropped, so the next sample asks again.
 */
export function createHopEnricher(origins: OriginLookup, names: AsnNameLookup | null, options: EnricherOptions = {}): HopEnricher & {
  stats(): { originLookups: number; nameLookups: number };
} {
  const size = options.cacheSize ?? DEFAULT_CACHE_SIZE;
  const originBudget = options.budgets?.origins;
  const nameBudget = options.budgets?.names;
  const originCache = new BoundedCache<string, Promise<Asn | null>>(size);
  const nameCache = new BoundedCache<Asn, Promise<string | null>>(size);
  let originLookups = 0;
  let nameLookups = 0;

  function cached<K, V>(cache: BoundedCache<K, Promise<V>>, key: K, load: () => Promise<V>): Promise<V> {
    let p = cache.get(key);
    if (!p) {
      p = load();
      const mine = p;
      // Drop a rejection (only if the entry is still this promise), so failures are retried.
      mine.catch(() => {
        if (cache.get(key) === mine) cache.delete(key);
      });
      cache.set(key, p);
    }
    return p;
  }

  const originAt = (address: string, at: string) =>
    cached(originCache, `${address}@${at}`, () => {
      originLookups += 1;
      return origins.originAt(address, at, { budget: originBudget });
    });
  const nameOf = (asn: Asn): Promise<string | null> => {
    if (!names) return Promise.resolve(null);
    return cached(nameCache, asn, () => {
      nameLookups += 1;
      return names.name(asn, { budget: nameBudget });
    }).catch((e: unknown) => {
      // A name is an annotation: losing it must not cost the origin.
      if (e instanceof LookupFailedError) return null;
      throw e;
    });
  };

  return {
    async enrich(hops, at) {
      // Origins first, all of them: one failure means no enriched path at all, and no name
      // lookup is spent on it.
      const asns = await Promise.all(hops.map((h) => (h.answered && h.address ? originAt(h.address, at) : Promise.resolve(h.asn))));
      return Promise.all(
        hops.map(async (h, i) => {
          if (!h.answered || !h.address) return { ...h };
          const asn = asns[i] ?? h.asn;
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
  /**
   * Set when an origin lookup failed: the path is the probe path, unchanged, and its ASNs did
   * not come from the lookup, so path-shape rules must not compare it with enriched paths.
   */
  skipped: LookupFailedError | null;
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
  let hops: Hop[];
  try {
    hops = await enricher.enrich(path.hops, sample.measuredAt);
  } catch (e) {
    if (e instanceof LookupFailedError) return { path, repointed: false, skipped: e };
    throw e;
  }
  const hash = await asHash(hops);
  if (hash === path.asHash) {
    if (path.enrichedAt === null) {
      await repos.paths.setEnrichment(path.id, hops, now);
      return { path: { ...path, hops, enrichedAt: now }, repointed: false, skipped: null };
    }
    return { path, repointed: false, skipped: null };
  }
  const input = { ipHash: path.ipHash, asHash: hash, hops, hopCount: hops.length, firstSeenAt: sample.measuredAt, enrichedAt: now };
  const inserted = await repos.paths.insertIfAbsent(input);
  await repos.samples.setPath(sample.id, inserted.id);
  return { path: { id: inserted.id, ...input }, repointed: true, skipped: null };
}
