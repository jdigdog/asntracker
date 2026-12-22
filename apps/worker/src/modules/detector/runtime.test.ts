import { LookupFailedError, type Asn, type AsnNameLookup, type BgpState, type LookupBudget, type ModuleContext, type OriginLookup, type Settings, type SettingsReader, type WatchedPrefix } from '@routemon/contracts';
import { NO_PROVIDERS, captureLogger, createTestContext } from '@routemon/contracts/testing';
import { describe, expect, it } from 'vitest';
import { runtimeEnricher } from './index';
import { TEST_SETTINGS, bgpState, hops, type HopSpec } from './testing';

const AT = '2027-01-09T17:00:00Z';
const RANGE = '198.51.100.0/22';
const W = (campaignId: string, prefix: string): WatchedPrefix => ({
  campaignId, prefix, parentRange: RANGE, regionId: null, origin: 'published', firstSeenAt: AT, lastSeenAt: AT, active: true,
});

function harness(opts: { origins?: OriginLookup | null; names?: AsnNameLookup | null; settings?: Partial<Settings>; states?: Record<string, BgpState>; failWatchedOnce?: boolean } = {}) {
  const reads = { watched: [] as string[], states: [] as string[] };
  let failNext = opts.failWatchedOnce ?? false;
  const repos = {
    watchedPrefixes: {
      list: async (campaignId: string) => {
        reads.watched.push(campaignId);
        if (failNext) {
          failNext = false;
          throw new Error('D1 unavailable');
        }
        return [W(campaignId, RANGE), W(campaignId, '198.51.100.0/24')];
      },
    },
    bgpStates: { latest: async (prefix: string, at: string) => (reads.states.push(`${prefix}@${at}`), opts.states?.[prefix] ?? null) },
  } as never;
  const values = { ...TEST_SETTINGS, ...opts.settings } as Settings;
  const settings = { all: async () => values, get: async (k: keyof Settings) => values[k] } as SettingsReader;
  const log = captureLogger();
  const ctx = (): ModuleContext =>
    createTestContext({ repos, settings, log, providers: { ...NO_PROVIDERS, origins: opts.origins === undefined ? null : opts.origins, asnNames: opts.names ?? null } });
  return { reads, ctx, log };
}

const recording = () => {
  const calls: { address: string; maxAgeMs?: number; budget?: LookupBudget }[] = [];
  const lookup: OriginLookup = { originAt: async (address, _at, o) => (calls.push({ address, maxAgeMs: o?.maxAgeMs, budget: o?.budget }), 64999) };
  return { lookup, calls };
};

describe('runtime enricher', () => {
  it('is off when the runtime has no origin lookup, and reads nothing', async () => {
    const h = harness({ origins: null });
    expect(await runtimeEnricher(h.ctx(), 'c1')).toBeNull();
    expect(h.reads).toEqual({ watched: [], states: [] });
  });

  it('is one enricher per batch and campaign; reads the campaign watch list once and memoises state reads', async () => {
    const r = recording();
    const h = harness({ origins: r.lookup, states: { '198.51.100.0/24': bgpState([{ asn: 64510, peerShare: 1 }], { prefix: '198.51.100.0/24', polledAt: '2027-01-09T16:58:00Z' }) } });
    const ctx = h.ctx();
    const e1 = (await runtimeEnricher(ctx, 'c1'))!;
    expect(await runtimeEnricher(ctx, 'c1')).toBe(e1);
    const path = hops([['203.0.113.1', 64502], ['198.51.100.9', 64496]]);
    expect((await e1.enrich(path, AT)).map((x) => x.asn)).toEqual([64999, 64510]);
    // Another address of the same prefix at the same time: no new state read.
    await e1.enrich(hops([['198.51.100.10', 64496]]), AT);
    expect(h.reads.watched).toEqual(['c1']);
    expect(h.reads.states).toEqual([`198.51.100.0/24@${AT}`]);
    // A new batch reads again.
    await (await runtimeEnricher(h.ctx(), 'c1'))!.enrich(path, AT);
    expect(h.reads.watched).toEqual(['c1', 'c1']);
  });

  it('builds an origin budget and a separate name budget per batch from their settings, shared across campaigns', async () => {
    const r = recording();
    const nameBudgets: (LookupBudget | undefined)[] = [];
    const names: AsnNameLookup = { name: async (_a, o) => (nameBudgets.push(o?.budget), 'x') };
    const h = harness({ origins: r.lookup, names, settings: { 'enrich.lookup.max_per_invocation': 7, 'enrich.lookup.names_max_per_invocation': 3 } });
    const ctx = h.ctx();
    await (await runtimeEnricher(ctx, 'c1'))!.enrich(hops([['203.0.113.1', 64502]]), AT);
    await (await runtimeEnricher(ctx, 'c2'))!.enrich(hops([['203.0.113.2', 64502]]), AT);
    expect(r.calls.map((c) => c.budget)).toEqual([{ remaining: 7 }, { remaining: 7 }]);
    expect(r.calls[0]!.budget).toBe(r.calls[1]!.budget);
    expect(nameBudgets[0]).toEqual({ remaining: 3 });
    expect(nameBudgets[0]).not.toBe(r.calls[0]!.budget);
    await (await runtimeEnricher(h.ctx(), 'c1'))!.enrich(hops([['203.0.113.1', 64502]]), AT);
    expect(r.calls[2]!.budget).not.toBe(r.calls[0]!.budget);
  });

  it('takes the age limits from settings and logs campaign-range fallbacks, bounded per batch', async () => {
    const r = recording();
    const h = harness({
      origins: r.lookup,
      settings: { 'enrich.campaign_range_max_age_minutes': 3, 'enrich.own_state_max_age_minutes': 10 },
      states: { '198.51.100.0/24': bgpState([{ asn: 64510, peerShare: 1 }], { prefix: '198.51.100.0/24', polledAt: '2027-01-09T16:49:00Z' }) },
    });
    const e = (await runtimeEnricher(h.ctx(), 'c1'))!;
    // 11 minutes old > 10: fallback with 3 minutes.
    await e.enrich(hops(Array.from({ length: 8 }, (_, i) => [`198.51.101.${i + 1}`, 64496] as [string, number])), AT);
    expect(r.calls.every((c) => c.maxAgeMs === 3 * 60_000)).toBe(true);
    expect(h.log.entries.filter((x) => x.message.includes('campaign-range address'))).toHaveLength(5);
  });

  it('does not keep a rejected watch-list read: the next message of the batch reads again', async () => {
    const r = recording();
    const h = harness({ origins: r.lookup, failWatchedOnce: true });
    const ctx = h.ctx();
    const e = (await runtimeEnricher(ctx, 'c1'))!;
    await expect(e.enrich(hops([['198.51.100.9', 64496]]), AT)).rejects.toThrow('D1 unavailable');
    expect((await e.enrich(hops([['198.51.100.9', 64496]]), AT))[0]!.asn).toBe(64999);
    expect(h.reads.watched).toEqual(['c1', 'c1']);
  });

  it('surfaces lookup failures from the provider as LookupFailedError', async () => {
    const failing: OriginLookup = { originAt: async () => Promise.reject(new LookupFailedError('rate limited')) };
    const e = (await runtimeEnricher(harness({ origins: failing }).ctx(), 'c1'))!;
    await expect(e.enrich(hops([['203.0.113.1', 64502]]), AT)).rejects.toBeInstanceOf(LookupFailedError);
  });

  describe('a cold batch', () => {
    /**
     * One round to one target from 50 sources, as a queue batch of 50 sample.ingested messages
     * delivered in order. 15 hops per path: 8 source-side hops unique to the source (its own
     * access ASN, then one of 5 upstreams), 3 regional transit hops shared by groups of 10
     * sources, 2 silent hops, the cloud edge and the target (shared by all). 417 distinct
     * addresses and 62 ASNs in all.
     */
    const SOURCES = 50;
    const round = Array.from({ length: SOURCES }, (_, s) => {
      const group = Math.floor(s / 10);
      const own: HopSpec[] = Array.from({ length: 8 }, (_, h) => [`2001:db8:${(s + 1).toString(16)}::${h + 1}`, h < 4 ? 65000 + s : 64600 + (s % 5)]);
      const transit: HopSpec[] = Array.from({ length: 3 }, (_, h) => [`2001:db8:ff${group}::${h + 1}`, 64700 + group]);
      return hops([...own, ...transit, [null, null], [null, null], ['2001:db8:fffe::1', 64800], ['2001:db8:ffff::1', 64801]]);
    });

    /** Behaves like the provider: isolate-wide caches, one budget unit per network call, failures not cached. */
    function isolate() {
      const origins = new Map<string, Asn>();
      const names = new Map<Asn, string>();
      const spend = (b?: LookupBudget) => {
        if (b) {
          if (!(b.remaining > 0)) throw new LookupFailedError('lookup budget spent');
          b.remaining -= 1;
        }
      };
      const calls = { origins: 0, names: 0 };
      const originLookup: OriginLookup = {
        originAt: async (address, _at, o) => {
          if (origins.has(address)) return origins.get(address)!;
          spend(o?.budget);
          calls.origins += 1;
          const asn = round.flat().find((h) => h.address === address)!.asn!;
          origins.set(address, asn);
          return asn;
        },
      };
      const nameLookup: AsnNameLookup = {
        name: async (asn, o) => {
          if (names.has(asn)) return names.get(asn)!;
          spend(o?.budget);
          calls.names += 1;
          names.set(asn, `Example ${asn}`);
          return names.get(asn)!;
        },
      };
      return { originLookup, nameLookup, calls };
    }

    /** Delivers the round as one batch; returns, per sample, whether it was enriched. */
    async function batch(h: ReturnType<typeof harness>) {
      const ctx = h.ctx();
      const out: boolean[] = [];
      for (const path of round) {
        const e = (await runtimeEnricher(ctx, 'c1'))!;
        try {
          const enriched = await e.enrich(path, AT);
          // Origins all came from the lookup; names may be missing only if their budget ran out.
          expect(enriched.filter((x) => x.answered).every((x) => x.asn !== null)).toBe(true);
          out.push(true);
        } catch (err) {
          expect(err).toBeInstanceOf(LookupFailedError);
          out.push(false);
        }
      }
      return out;
    }

    it('at the default 100 lookups, enriches the first 11 of 50 samples and skips 39 (78%); names never cost an origin', async () => {
      const iso = isolate();
      const h = harness({ origins: iso.originLookup, names: iso.nameLookup, settings: { 'enrich.lookup.max_per_invocation': 100 } });
      const first = await batch(h);
      // A prefix of the batch is enriched; once the origin budget is spent the rest is skipped
      // (those samples keep their probe paths, skip the path-shape rules, and are left out of
      // path baselines). Sample 12 needs 8 new origins with 4 left: those 4 are spent, and kept
      // by the isolate cache for the next batch.
      expect(first.indexOf(false)).toBe(11);
      expect(first.filter(Boolean)).toHaveLength(11);
      expect(iso.calls.origins).toBe(100);
      // Names of the 11 enriched paths: 11 access ASNs, 5 upstreams, 2 regional, edge, target.
      expect(iso.calls.names).toBe(20);

      // The isolate stays warm: each later batch (a later round) enriches more, all by the 5th.
      const enrichedPerBatch = [first.filter(Boolean).length];
      while (enrichedPerBatch.length < 6 && enrichedPerBatch[enrichedPerBatch.length - 1]! < SOURCES) enrichedPerBatch.push((await batch(h)).filter(Boolean).length);
      expect(enrichedPerBatch).toEqual([11, 23, 35, 47, 50]);
    });

    it('enriched share of a cold batch by enrich.lookup.max_per_invocation', async () => {
      const share: Record<number, number> = {};
      for (const max of [100, 200, 300, 400, 450]) {
        const iso = isolate();
        const enriched = (await batch(harness({ origins: iso.originLookup, names: iso.nameLookup, settings: { 'enrich.lookup.max_per_invocation': max } }))).filter(Boolean).length;
        share[max] = enriched / SOURCES;
        expect(iso.calls.origins).toBeLessThanOrEqual(max);
        expect(iso.calls.names).toBeLessThanOrEqual(max);
      }
      expect(share).toEqual({ 100: 0.22, 200: 0.46, 300: 0.7, 400: 0.94, 450: 1 });
    });
  });
});
