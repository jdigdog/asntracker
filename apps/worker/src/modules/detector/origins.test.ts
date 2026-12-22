import { LookupFailedError, type BgpState, type OriginLookup, type OriginLookupOptions, type WatchedPrefix } from '@routemon/contracts';
import { describe, expect, it } from 'vitest';
import { topOrigin, watchedOriginLookup, type WatchedOriginOptions } from './origins';
import { bgpState } from './testing';

const AT = '2027-01-09T17:00:00Z';
const RANGE = '198.51.100.0/22';
const watched = (prefix: string, active = true): WatchedPrefix => ({
  campaignId: 'c1', prefix, parentRange: RANGE, regionId: null, origin: 'published', firstSeenAt: AT, lastSeenAt: AT, active,
});
const state = (prefix: string, polledAt: string, origins: { asn: number; peerShare: number }[]): BgpState => bgpState(origins, { prefix, polledAt });

function source(states: Record<string, BgpState | null>, list = [watched(RANGE), watched('198.51.100.0/24')]) {
  const asked: string[] = [];
  return { asked, source: { watched: async () => list, latest: async (prefix: string) => (asked.push(prefix), states[prefix] ?? null) } };
}

function fallback(asn: number | null) {
  const calls: [string, OriginLookupOptions | undefined][] = [];
  const lookup: OriginLookup = { originAt: async (a, _t, o) => (calls.push([a, o]), asn) };
  return { lookup, calls };
}

const OPTIONS: WatchedOriginOptions = { ownStateMaxAgeMs: 360 * 60_000, campaignRangeMaxAgeMs: 5 * 60_000 };

describe('watched-prefix origin lookup', () => {
  it('uses the most specific active watched prefix and its top origin by peer share', async () => {
    const s = source({ '198.51.100.0/24': state('198.51.100.0/24', '2027-01-09T16:59:00Z', [{ asn: 64500, peerShare: 0.3 }, { asn: 64510, peerShare: 0.7 }]) });
    const f = fallback(64999);
    expect(await watchedOriginLookup(s.source, f.lookup, OPTIONS).originAt('198.51.100.9', AT)).toBe(64510);
    expect(s.asked).toEqual(['198.51.100.0/24']);
    expect(f.calls).toEqual([]);
  });

  it('ignores inactive watched prefixes', async () => {
    const s = source(
      { '198.51.100.0/22': state(RANGE, '2027-01-09T16:59:00Z', [{ asn: 64500, peerShare: 1 }]) },
      [watched(RANGE), watched('198.51.100.0/24', false)],
    );
    expect(await watchedOriginLookup(s.source, null, OPTIONS).originAt('198.51.100.9', AT)).toBe(64500);
    expect(s.asked).toEqual([RANGE]);
  });

  it('breaks peer-share ties by the lower ASN; no origins means no answer', () => {
    expect(topOrigin({ origins: [{ asn: 64510, peerShare: 0.5 }, { asn: 64500, peerShare: 0.5 }] })).toBe(64500);
    expect(topOrigin({ origins: [] })).toBeNull();
  });

  it('accepts own state exactly own_state_max_age old, and falls back one millisecond later', async () => {
    const polled = '2027-01-09T11:00:00Z';
    const s = source({ '198.51.100.0/24': state('198.51.100.0/24', polled, [{ asn: 64510, peerShare: 1 }]) });
    const f = fallback(64999);
    const l = watchedOriginLookup(s.source, f.lookup, OPTIONS);
    expect(await l.originAt('198.51.100.9', AT)).toBe(64510);
    expect(await l.originAt('198.51.100.9', '2027-01-09T17:00:00.001Z')).toBe(64999);
  });

  it('falls back for a campaign-range address without recent own state, with campaign_range_max_age, and reports it', async () => {
    const s = source({ '198.51.100.0/24': state('198.51.100.0/24', '2027-01-09T09:00:00Z', [{ asn: 64510, peerShare: 1 }]) }, [watched('198.51.100.0/24')]);
    const f = fallback(64999);
    const reported: unknown[] = [];
    const budget = { remaining: 5 };
    const l = watchedOriginLookup(s.source, f.lookup, { ...OPTIONS, onRangeFallback: (a, d) => reported.push([a, d]) });
    // Stale state for a watched prefix.
    expect(await l.originAt('198.51.100.9', AT, { budget })).toBe(64999);
    // Inside the published range but not in an active watched prefix.
    expect(await l.originAt('198.51.101.9', AT, { budget })).toBe(64999);
    expect(f.calls).toEqual([
      ['198.51.100.9', { budget, maxAgeMs: 5 * 60_000 }],
      ['198.51.101.9', { budget, maxAgeMs: 5 * 60_000 }],
    ]);
    expect(reported).toEqual([
      ['198.51.100.9', { prefix: '198.51.100.0/24', reason: 'no_recent_state' }],
      ['198.51.101.9', { prefix: null, reason: 'no_watched_prefix' }],
    ]);
  });

  it('passes the caller options unchanged for transit addresses, and reports nothing', async () => {
    const s = source({});
    const f = fallback(64999);
    const reported: unknown[] = [];
    const budget = { remaining: 5 };
    const l = watchedOriginLookup(s.source, f.lookup, { ...OPTIONS, onRangeFallback: (a) => reported.push(a) });
    expect(await l.originAt('192.0.2.1', AT, { budget })).toBe(64999);
    expect(f.calls).toEqual([['192.0.2.1', { budget }]]);
    expect(s.asked).toEqual([]);
    expect(reported).toEqual([]);
    expect(await watchedOriginLookup(s.source, null, OPTIONS).originAt('192.0.2.1', AT)).toBeNull();
  });

  it('lets a lookup failure through, so it is not mistaken for "no route"', async () => {
    const s = source({});
    const failing: OriginLookup = { originAt: async () => Promise.reject(new LookupFailedError('budget spent')) };
    await expect(watchedOriginLookup(s.source, failing, OPTIONS).originAt('192.0.2.1', AT)).rejects.toBeInstanceOf(LookupFailedError);
  });
});
