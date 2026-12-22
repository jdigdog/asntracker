import { LookupFailedError, SettingsSchema, type Asn, type AsnNameLookup, type BgpState, type LookupBudget, type ModuleContext, type OriginLookup, type Settings, type SettingsReader, type WatchedPrefix } from '@routemon/contracts';
import { NO_PROVIDERS, captureLogger, createTestContext, fixedClock } from '@routemon/contracts/testing';
import { beforeEach, describe, expect, it } from 'vitest';
import { resetLookupBudgets } from './budgets';
import { runtimeEnricher } from './index';
import { TEST_SETTINGS, bgpState, hops, type HopSpec } from './testing';

const AT = '2027-01-09T17:00:00Z';
const RANGE = '198.51.100.0/22';
const W = (campaignId: string, prefix: string): WatchedPrefix => ({
  campaignId, prefix, parentRange: RANGE, regionId: null, origin: 'published', firstSeenAt: AT, lastSeenAt: AT, active: true,
});

beforeEach(() => resetLookupBudgets());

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
  // One clock for every batch of the harness: the lookup budgets are per isolate and window.
  const clock = fixedClock(AT);
  const ctx = (): ModuleContext =>
    createTestContext({ repos, settings, log, clock, providers: { ...NO_PROVIDERS, origins: opts.origins === undefined ? null : opts.origins, asnNames: opts.names ?? null } });
  return { reads, ctx, log, clock, values };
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

  it('uses one origin budget and a separate name budget per isolate, capped from their settings', async () => {
    const r = recording();
    const nameBudgets: (LookupBudget | undefined)[] = [];
    const names: AsnNameLookup = { name: async (_a, o) => (nameBudgets.push(o?.budget), 'x') };
    const h = harness({ origins: r.lookup, names, settings: { 'enrich.lookup.origins_per_5min': 7, 'enrich.lookup.names_per_5min': 3 } });
    const ctx = h.ctx();
    await (await runtimeEnricher(ctx, 'c1'))!.enrich(hops([['203.0.113.1', 64502]]), AT);
    await (await runtimeEnricher(ctx, 'c2'))!.enrich(hops([['203.0.113.2', 64502]]), AT);
    // A later batch of the same isolate shares them too.
    await (await runtimeEnricher(h.ctx(), 'c1'))!.enrich(hops([['203.0.113.1', 64502]]), AT);
    const [b0, b1, b2] = r.calls.map((c) => c.budget!);
    expect(b0!.remaining).toBe(7);
    expect(b1).toBe(b0);
    expect(b2).toBe(b0);
    expect(nameBudgets[0]!.remaining).toBe(3);
    expect(nameBudgets[0]).not.toBe(b0);
  });

  describe('per-5-minute windows', () => {
    /** Spends one unit per call, like the provider; no cache, so every call is a network call. */
    const spending = () => {
      let calls = 0;
      const lookup: OriginLookup = {
        originAt: async (_a, _t, o) => {
          if (o?.budget) {
            if (!(o.budget.remaining > 0)) throw new LookupFailedError('lookup budget spent');
            o.budget.remaining -= 1;
          }
          calls += 1;
          return 64999;
        },
      };
      return { lookup, calls: () => calls };
    };
    const one = (i: number) => hops([[`203.0.113.${i}`, 64502]]);

    it('cap lookups across batches until the clock enters the next window, then refill, also mid-batch', async () => {
      const f = spending();
      const h = harness({ origins: f.lookup, settings: { 'enrich.lookup.origins_per_5min': 3 } });
      h.clock.set('2027-01-09T17:00:10Z');
      const e1 = (await runtimeEnricher(h.ctx(), 'c1'))!;
      await e1.enrich(one(1), AT);
      await e1.enrich(one(2), AT);
      // Next batch, same window: one lookup left.
      h.clock.set('2027-01-09T17:04:59Z');
      const e2 = (await runtimeEnricher(h.ctx(), 'c1'))!;
      await e2.enrich(one(3), AT);
      await expect(e2.enrich(one(4), AT)).rejects.toBeInstanceOf(LookupFailedError);
      expect(f.calls()).toBe(3);
      // The clock-aligned window rolls at 17:05:00; the batch still running gets the new one.
      h.clock.set('2027-01-09T17:05:00Z');
      await e2.enrich(one(4), AT);
      expect(f.calls()).toBe(4);
    });

    it('apply a changed cap to the current window, keeping what it spent', async () => {
      const f = spending();
      const h = harness({ origins: f.lookup, settings: { 'enrich.lookup.origins_per_5min': 3 } });
      const e1 = (await runtimeEnricher(h.ctx(), 'c1'))!;
      await e1.enrich(one(1), AT);
      await e1.enrich(one(2), AT);
      h.values['enrich.lookup.origins_per_5min'] = 2;
      await expect((await runtimeEnricher(h.ctx(), 'c1'))!.enrich(one(3), AT)).rejects.toBeInstanceOf(LookupFailedError);
      h.values['enrich.lookup.origins_per_5min'] = 4;
      const e3 = (await runtimeEnricher(h.ctx(), 'c1'))!;
      await e3.enrich(one(3), AT);
      await e3.enrich(one(4), AT);
      await expect(e3.enrich(one(5), AT)).rejects.toBeInstanceOf(LookupFailedError);
      expect(f.calls()).toBe(4);
    });

    it('are kept apart for origins and names: spent names never stop an origin lookup', async () => {
      let originCalls = 0;
      const origins: OriginLookup = {
        originAt: async (address, _t, o) => {
          if (!(o!.budget!.remaining > 0)) throw new LookupFailedError('lookup budget spent');
          o!.budget!.remaining -= 1;
          originCalls += 1;
          return 64990 + Number(address.split('.')[3]);
        },
      };
      let nameCalls = 0;
      const names: AsnNameLookup = {
        name: async (asn, o) => {
          if (!(o!.budget!.remaining > 0)) throw new LookupFailedError('lookup budget spent');
          o!.budget!.remaining -= 1;
          nameCalls += 1;
          return `Example ${asn}`;
        },
      };
      const h = harness({ origins, names, settings: { 'enrich.lookup.origins_per_5min': 5, 'enrich.lookup.names_per_5min': 1 } });
      const e = (await runtimeEnricher(h.ctx(), 'c1'))!;
      const out = await e.enrich(hops([['203.0.113.1', 64502], ['203.0.113.2', 64503], ['203.0.113.3', 64504]]), AT);
      // Names ran out after one; every origin still came from the lookup.
      expect(out.map((x) => x.asn)).toEqual([64991, 64992, 64993]);
      expect(out.filter((x) => x.asnName !== null)).toHaveLength(1);
      expect([originCalls, nameCalls]).toEqual([3, 1]);
    });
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

    it('at the default caps, enriched share per batch over consecutive window-mode rounds; never more lookups than a window allows', async () => {
      // The contract's defaults for the two keys.
      const caps = {
        origins: SettingsSchema.shape['enrich.lookup.origins_per_5min'].parse(undefined),
        names: SettingsSchema.shape['enrich.lookup.names_per_5min'].parse(undefined),
      };
      expect(caps).toEqual({ origins: 200, names: 100 });
      const iso = isolate();
      const h = harness({ origins: iso.originLookup, names: iso.nameLookup, settings: { 'enrich.lookup.origins_per_5min': caps.origins, 'enrich.lookup.names_per_5min': caps.names } });

      // One 50-sample batch per round, rounds every cadence.window.mtr_minutes (2) from 17:00:
      // three rounds share the 17:00 window, two the 17:05 window, and so on.
      const perWindow = new Map<number, { origins: number; names: number }>();
      const share: number[] = [];
      const firstBatch: boolean[] = [];
      for (let i = 0; i < 8 && share.at(-1) !== 1; i++) {
        const at = Date.parse('2027-01-09T17:00:00Z') + i * 2 * 60_000;
        h.clock.set(new Date(at));
        const before = { ...iso.calls };
        const out = await batch(h);
        if (i === 0) firstBatch.push(...out);
        share.push(out.filter(Boolean).length / SOURCES);
        const w = Math.floor(at / (5 * 60_000));
        const spent = perWindow.get(w) ?? { origins: 0, names: 0 };
        perWindow.set(w, { origins: spent.origins + iso.calls.origins - before.origins, names: spent.names + iso.calls.names - before.names });
      }
      // Enriched share per batch. A prefix of a batch is enriched; once the window's origin
      // budget is spent the rest is skipped (those samples keep their probe paths, skip the
      // path-shape rules, and are left out of path baselines) until the window rolls. Answers
      // already fetched stay in the isolate cache, so each window enriches more samples.
      console.log('detector cold batch: enriched share per batch at the default caps', share);
      expect(firstBatch.indexOf(false)).toBe(firstBatch.filter(Boolean).length);
      // 17:00, 17:02, 17:04 share the first window: 23 samples, the same 23 each time (later
      // rounds of the window only hit the cache). 17:06 and 17:08: 47. 17:10: all 50.
      expect(share).toEqual([0.46, 0.46, 0.46, 0.94, 0.94, 1]);
      for (const spent of perWindow.values()) {
        expect(spent.origins).toBeLessThanOrEqual(caps.origins);
        expect(spent.names).toBeLessThanOrEqual(caps.names);
      }
      // Every address and every ASN looked up once, in all.
      expect(iso.calls).toEqual({ origins: 417, names: 62 });
    });
  });
});
