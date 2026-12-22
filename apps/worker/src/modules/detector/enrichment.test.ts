import { LookupFailedError, asHash, ipHash, type Asn, type AsnNameLookup, type OriginLookup, type Path } from '@routemon/contracts';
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

  it('keeps the probe ASN when the lookup has no covering route', async () => {
    const none: OriginLookup = { originAt: async () => null };
    const out = await createHopEnricher(none, null).enrich(hops([['198.51.100.7', 64499]]), FLIP);
    expect(out[0]!.asn).toBe(64499);
  });

  it('fails the whole path when the origin lookup fails for one hop, instead of mixing probe and lookup ASNs', async () => {
    const origins = new FakeOrigins();
    const flaky: OriginLookup = {
      originAt: async (a, t) => (a === '203.0.113.1' ? Promise.reject(new LookupFailedError('rate limited', '2027-01-09T17:10:00Z')) : origins.originAt(a, t)),
    };
    await expect(createHopEnricher(flaky, names).enrich(hops(spec.map((s) => [...s])), FLIP)).rejects.toBeInstanceOf(LookupFailedError);
  });

  it('drops only the name when the name lookup fails', async () => {
    const failingNames: AsnNameLookup = { name: async (asn) => (asn === 64500 ? Promise.reject(new LookupFailedError('budget spent')) : `Example ${asn}`) };
    const out = await createHopEnricher(new FakeOrigins(), failingNames).enrich(hops(spec.map((s) => [...s])), '2027-01-09T17:04:00Z');
    expect(out.map((h) => h.asn)).toEqual([64502, null, null, 64500]);
    expect(out[3]!.asnName).toBeNull();
    expect(out[0]!.asnName).toBe('Example 64502');
  });

  it('does not cache failed lookups: the next path asks again', async () => {
    let fail = true;
    let calls = 0;
    let nameCalls = 0;
    const origins: OriginLookup = {
      originAt: async () => {
        calls += 1;
        if (fail) throw new LookupFailedError('breaker open');
        return 64500;
      },
    };
    const flakyNames: AsnNameLookup = {
      name: async () => {
        nameCalls += 1;
        if (nameCalls === 1) throw new LookupFailedError('rate limited');
        return 'Example Region Net';
      },
    };
    const enricher = createHopEnricher(origins, flakyNames);
    const h = hops([[TARGET_ADDRESS, 64496]]);
    await expect(enricher.enrich(h, FLIP)).rejects.toThrow('breaker open');
    fail = false;
    const first = await enricher.enrich(h, FLIP);
    expect(first[0]).toMatchObject({ asn: 64500, asnName: null });
    const second = await enricher.enrich(h, FLIP);
    expect(second[0]).toMatchObject({ asn: 64500, asnName: 'Example Region Net' });
    expect(calls).toBe(2);
    expect(nameCalls).toBe(2);
  });

  it('propagates errors that are not lookup failures (the queue retries)', async () => {
    const broken: OriginLookup = { originAt: async () => Promise.reject(new Error('D1 unavailable')) };
    await expect(createHopEnricher(broken, null).enrich(hops([[TARGET_ADDRESS, 64496]]), FLIP)).rejects.toThrow('D1 unavailable');
  });

  it('passes the origin budget to origin lookups and the name budget to name lookups', async () => {
    const budgets = { origins: { remaining: 10 }, names: { remaining: 10 } };
    const seen: unknown[] = [];
    const origins: OriginLookup = { originAt: async (_a, _t, o) => (seen.push(o?.budget), 64500) };
    const n: AsnNameLookup = { name: async (_asn, o) => (seen.push(o?.budget), 'x') };
    await createHopEnricher(origins, n, { budgets }).enrich(hops([[TARGET_ADDRESS, 64496]]), FLIP);
    expect(seen).toHaveLength(2);
    expect(seen[0]).toBe(budgets.origins);
    expect(seen[1]).toBe(budgets.names);
  });

  it('spent name budget never costs an origin: names only drop, paths are still enriched', async () => {
    const budgets = { origins: { remaining: 3 }, names: { remaining: 1 } };
    const spend = (b: { remaining: number } | undefined) => {
      if (b) {
        if (b.remaining <= 0) throw new LookupFailedError('lookup budget spent');
        b.remaining -= 1;
      }
    };
    const origins: OriginLookup = { originAt: async (a, _t, o) => (spend(o?.budget), a === TARGET_ADDRESS ? 64500 : 64502 + Number(a.split('.')[3])) };
    const n: AsnNameLookup = { name: async (asn, o) => (spend(o?.budget), `Example ${asn}`) };
    const e = createHopEnricher(origins, n, { budgets });
    // Sample 1 asks one origin and one name; sample 2 asks two new origins and two new names.
    const first = await e.enrich(hops([[TARGET_ADDRESS, 64496]]), FLIP);
    const second = await e.enrich(hops([['203.0.113.1', 64502], ['203.0.113.2', 64502], [TARGET_ADDRESS, 64496]]), FLIP);
    expect(first.map((h) => [h.asn, h.asnName])).toEqual([[64500, 'Example 64500']]);
    // The names budget ran out, the origins did not: ASNs are all from the lookup.
    expect(second.map((h) => h.asn)).toEqual([64503, 64504, 64500]);
    expect(second.map((h) => h.asnName)).toEqual([null, null, 'Example 64500']);
    expect(budgets).toEqual({ origins: { remaining: 0 }, names: { remaining: 0 } });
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

  it('leaves the path and the sample alone when an origin lookup fails', async () => {
    const { repos, path } = await setup();
    const writes: string[] = [];
    const paths = { ...repos.paths, setEnrichment: async () => void writes.push('setEnrichment'), insertIfAbsent: async () => (writes.push('insert'), { id: 0, created: false }) };
    const samples = { ...repos.samples, setPath: async () => void writes.push('setPath') };
    const failing: OriginLookup = { originAt: async () => Promise.reject(new LookupFailedError('breaker open', '2027-01-09T17:10:00Z')) };
    const res = await enrichSamplePath({ paths, samples }, createHopEnricher(failing, names), { id: 7, measuredAt: FLIP }, path, FLIP);
    expect(res.path).toBe(path);
    expect(res.repointed).toBe(false);
    expect(res.skipped).toBeInstanceOf(LookupFailedError);
    expect(res.skipped!.retryAt).toBe('2027-01-09T17:10:00Z');
    expect(writes).toEqual([]);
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
