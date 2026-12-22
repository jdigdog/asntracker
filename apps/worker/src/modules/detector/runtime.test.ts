import { LookupFailedError, type AsnNameLookup, type BgpState, type LookupBudget, type ModuleContext, type OriginLookup, type Settings, type SettingsReader, type WatchedPrefix } from '@routemon/contracts';
import { NO_PROVIDERS, captureLogger, createTestContext } from '@routemon/contracts/testing';
import { describe, expect, it } from 'vitest';
import { runtimeEnricher } from './index';
import { TEST_SETTINGS, bgpState, hops } from './testing';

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

  it('builds one budget per batch from enrich.lookup.max_per_invocation, shared across campaigns and by names', async () => {
    const r = recording();
    const nameBudgets: (LookupBudget | undefined)[] = [];
    const names: AsnNameLookup = { name: async (_a, o) => (nameBudgets.push(o?.budget), 'x') };
    const h = harness({ origins: r.lookup, names, settings: { 'enrich.lookup.max_per_invocation': 7 } });
    const ctx = h.ctx();
    await (await runtimeEnricher(ctx, 'c1'))!.enrich(hops([['203.0.113.1', 64502]]), AT);
    await (await runtimeEnricher(ctx, 'c2'))!.enrich(hops([['203.0.113.2', 64502]]), AT);
    expect(r.calls.map((c) => c.budget)).toEqual([{ remaining: 7 }, { remaining: 7 }]);
    expect(r.calls[0]!.budget).toBe(r.calls[1]!.budget);
    expect(nameBudgets[0]).toBe(r.calls[0]!.budget);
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
});
