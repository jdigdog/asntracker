import { asHash, ipHash, type Asn, type OriginLookup, type Path } from '@routemon/contracts';
import { PROBE_FIXTURES, loadFixture } from '@routemon/contracts/fixtures';
import { createTestDb } from '@routemon/contracts/testing';
import { createRepositories } from '@routemon/storage';
import { describe, expect, it } from 'vitest';
import { BoundedCache, createHopEnricher, enrichSamplePath } from './enrichment';
import { unresolvedSegments } from './segments';
import { TARGET_ADDRESS, hops } from './testing';

/** Origin table: the target prefix moves from 64496 to 64500 at FLIP. */
const FLIP = '2027-01-09T17:03:00Z';
class FakeOrigins implements OriginLookup {
  calls: string[] = [];
  async originAt(address: string, at: string): Promise<Asn | null> {
    this.calls.push(`${address}@${at}`);
    if (address.startsWith('192.0.2.')) return Date.parse(at) < Date.parse(FLIP) ? 64496 : 64500;
    if (address.startsWith('203.0.113.')) return 64502;
    return null;
  }
}
const names = { name: async (asn: Asn) => (asn === 64500 ? 'Example Region Net' : `Example ${asn}`) };

const spec = [
  ['203.0.113.1', 64502],
  [null, null],
  [null, null],
  [TARGET_ADDRESS, 64496],
] as const;

describe('hop enrichment', () => {
  it('annotates answered hops with the origin at measurement time and the ASN name; silent hops stay unresolved', async () => {
    const enricher = createHopEnricher(new FakeOrigins(), names);
    const before = await enricher.enrich(hops(spec.map((s) => [...s])), '2027-01-09T17:00:00Z');
    const after = await enricher.enrich(hops(spec.map((s) => [...s])), '2027-01-09T17:04:00Z');
    expect(before.map((h) => h.asn)).toEqual([64502, null, null, 64496]);
    expect(after.map((h) => h.asn)).toEqual([64502, null, null, 64500]);
    expect(after[3]!.asnName).toBe('Example Region Net');
    expect(after[1]).toMatchObject({ answered: false, asn: null, asnName: null, lossPct: null });
  });

  it('keeps the probe ASN when the lookup has no answer or fails', async () => {
    const failing: OriginLookup = { originAt: async () => Promise.reject(new Error('down')) };
    const out = await createHopEnricher(failing, null).enrich(hops([['198.51.100.7', 64499]]), FLIP);
    expect(out[0]!.asn).toBe(64499);
  });

  it('caches lookups per address and time, and names per ASN', async () => {
    const origins = new FakeOrigins();
    const enricher = createHopEnricher(origins, names);
    const h = hops(spec.map((s) => [...s]));
    await enricher.enrich(h, FLIP);
    await enricher.enrich(h, FLIP);
    expect(origins.calls).toHaveLength(2);
    expect(enricher.stats()).toEqual({ originLookups: 2, nameLookups: 2 });
    await enricher.enrich(h, '2027-01-09T17:05:00Z');
    expect(origins.calls).toHaveLength(4);
  });

  it('bounds the cache', () => {
    const c = new BoundedCache<number, number>(2);
    c.set(1, 1);
    c.set(2, 2);
    c.set(3, 3);
    expect(c.has(1)).toBe(false);
    expect(c.size).toBe(2);
  });
});

describe('hashing', () => {
  it('as_hash skips unanswered hops and collapses repeats; ip_hash keeps silent hops as *', async () => {
    const withSilent = hops([['203.0.113.1', 64502], [null, null], ['203.0.113.2', 64502], [TARGET_ADDRESS, 64496]]);
    const without = hops([['203.0.113.1', 64502], [TARGET_ADDRESS, 64496]]);
    expect(await asHash(withSilent)).toBe(await asHash(without));
    expect(await ipHash(withSilent)).not.toBe(await ipHash(without));
  });
});

describe('unresolved segments', () => {
  it('groups silent hops near the destination into one segment', () => {
    const fx = loadFixture(`${PROBE_FIXTURES}/mtr-tcp-blank-aws-hops.json`);
    const result = (fx.expected as { results: { hops: Parameters<typeof unresolvedSegments>[0] }[] }).results[0]!;
    expect(unresolvedSegments(result.hops)).toEqual([{ fromTtl: 5, toTtl: 6, hops: 2, nearDestination: true }]);
  });

  it('marks mid-path segments as not near the destination, and a silent tail as near', () => {
    const h = hops([['203.0.113.1', 64502], [null, null], ['203.0.113.2', 64502], ['203.0.113.3', 64502], [null, null], [null, null]]);
    expect(unresolvedSegments(h)).toEqual([
      { fromTtl: 2, toTtl: 2, hops: 1, nearDestination: false },
      { fromTtl: 5, toTtl: 6, hops: 2, nearDestination: true },
    ]);
    expect(unresolvedSegments(hops([['203.0.113.1', 64502]]))).toEqual([]);
  });
});

describe('enrichSamplePath', () => {
  async function setup() {
    const repos = createRepositories(createTestDb());
    const h = hops(spec.map((s) => [...s]));
    const ins = await repos.paths.insertIfAbsent({ ipHash: await ipHash(h), asHash: await asHash(h), hops: h, hopCount: h.length, firstSeenAt: FLIP, enrichedAt: null });
    const path = (await repos.paths.get(ins.id))!;
    return { repos, path };
  }

  it('records names on the same path when the AS path is unchanged', async () => {
    const { repos, path } = await setup();
    const res = await enrichSamplePath(repos, createHopEnricher(new FakeOrigins(), names), { id: 1, measuredAt: '2027-01-09T17:00:30Z' }, path, '2027-01-09T17:01:00Z');
    expect(res.repointed).toBe(false);
    const stored = (await repos.paths.get(path.id))!;
    expect(stored.enrichedAt).toBe('2027-01-09T17:01:00Z');
    expect(stored.hops[3]!.asnName).toBe('Example 64496');
  });

  it('inserts a new path row and re-points the sample when the origin moved', async () => {
    const { repos, path } = await setup();
    const repointed: [number, number][] = [];
    const samples = { ...repos.samples, setPath: async (sampleId: number, pathId: number) => void repointed.push([sampleId, pathId]) };
    const res = await enrichSamplePath(
      { paths: repos.paths, samples },
      createHopEnricher(new FakeOrigins(), names),
      { id: 7, measuredAt: '2027-01-09T17:04:30Z' },
      path,
      '2027-01-09T17:05:00Z',
    );
    expect(res.repointed).toBe(true);
    expect(res.path.id).not.toBe(path.id);
    expect(res.path.ipHash).toBe(path.ipHash);
    expect(res.path.asHash).not.toBe(path.asHash);
    expect(repointed).toEqual([[7, res.path.id]]);
    const stored = (await repos.paths.get(res.path.id)) as Path;
    expect(stored.hops[3]!.asn).toBe(64500);
    // The original row keeps its identity.
    expect((await repos.paths.get(path.id))!.asHash).toBe(path.asHash);
  });
});
