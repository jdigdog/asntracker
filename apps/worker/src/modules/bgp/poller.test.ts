import { readFileSync } from 'node:fs';
import { parseMessage, type Repositories, type Target } from '@routemon/contracts';
import { BGP_POLL_FIXTURES, loadFixture } from '@routemon/contracts/fixtures';
import { NO_PROVIDERS, captureLogger, createTestContext, createTestDb, fixedClock, FakeBus, FakeRawStore } from '@routemon/contracts/testing';
import { createRepositories, createSettingsReader, loadSeed } from '@routemon/storage';
import { beforeEach, describe, expect, it } from 'vitest';
import { armListeners, module } from './index';
import { MAX_POLLS_PER_TICK, nextBackoff, parseRateLimit, pollTick } from './poller';
import { FakePollProvider, rateLimited } from './testing';
import { MAX_DISCOVERED_PER_RANGE, MAX_REFRESH_RANGES_PER_TICK, originScanAsns } from './watchlist';

const SEED = JSON.parse(readFileSync(new URL('../../../../../seed/campaign-1.json', import.meta.url), 'utf8')) as unknown;
const CAMPAIGN = 'genesys-asn-2027';
const SEOUL = `${CAMPAIGN}:ap-northeast-2`;
const SYDNEY = `${CAMPAIGN}:ap-southeast-2`;
const RANGE = '52.129.96.0/20';
const WITHIN = (loadFixture(`${BGP_POLL_FIXTURES}/prefixes-within-range.json`).expected as { prefixes: string[] }).prefixes;
const PUBLISHED = 6;

interface Harness {
  repos: Repositories;
  provider: FakePollProvider;
  clock: ReturnType<typeof fixedClock>;
  bus: FakeBus;
  queries: { n: number };
  ctx: ReturnType<typeof createTestContext>;
  tick(at: string): Promise<Awaited<ReturnType<typeof pollTick>>>;
  /** First three baseline ticks: every published range refreshed (two per tick). */
  bootstrap(): Promise<void>;
}

async function harness(start = '2026-12-18T00:00:00Z'): Promise<Harness> {
  const db = createTestDb();
  const queries = { n: 0 };
  const prepare = db.prepare.bind(db);
  db.prepare = (sql: string) => {
    queries.n += 1;
    return prepare(sql);
  };
  let n = 0;
  const repos = createRepositories(db, { newId: () => `gap-${++n}` });
  await loadSeed(repos, SEED, { now: '2026-12-18T00:00:00Z' });
  const clock = fixedClock(start);
  const provider = new FakePollProvider(() => clock.now());
  provider.within.set(RANGE, WITHIN);
  const bus = new FakeBus();
  const ctx = createTestContext({
    repos,
    settings: createSettingsReader(repos.settings),
    providers: { ...NO_PROVIDERS, bgpPoll: provider },
    bus,
    clock,
    raw: new FakeRawStore(),
    log: captureLogger(),
  });
  const harness: Harness = {
    repos,
    provider,
    clock,
    bus,
    queries,
    ctx,
    async tick(at) {
      clock.set(at);
      return pollTick(ctx, new Date(at));
    },
    async bootstrap() {
      for (const at of ['2026-12-18T00:00:00Z', '2026-12-18T00:15:00Z', '2026-12-18T00:30:00Z']) await harness.tick(at);
    },
  };
  return harness;
}

let h: Harness;
beforeEach(async () => {
  h = await harness();
});

describe('watch list', () => {
  it('starts from the published ranges and stores announced more-specifics', async () => {
    await h.tick('2026-12-18T00:00:00Z');
    expect(h.provider.withinCalls).toEqual([RANGE, '169.150.104.0/21']);
    await h.tick('2026-12-18T00:01:00Z');
    expect(h.provider.withinCalls).toHaveLength(MAX_REFRESH_RANGES_PER_TICK);
    await h.tick('2026-12-18T00:15:00Z');
    await h.tick('2026-12-18T00:30:00Z');
    expect(h.provider.withinCalls).toHaveLength(PUBLISHED);
    const watched = await h.repos.watchedPrefixes.list(CAMPAIGN);
    expect(watched).toHaveLength(PUBLISHED + WITHIN.length - 1);
    const discovered = watched.filter((w) => w.origin === 'discovered');
    expect(discovered.map((w) => w.prefix).sort()).toEqual(WITHIN.filter((p) => p !== RANGE));
    expect(discovered.every((w) => w.parentRange === RANGE && w.active)).toBe(true);
  });

  it('refreshes daily and deactivates prefixes no longer announced', async () => {
    await h.bootstrap();
    h.provider.within.set(RANGE, WITHIN.filter((p) => p !== '52.129.97.0/24'));
    await h.tick('2026-12-18T23:45:00Z');
    expect(h.provider.withinCalls).toHaveLength(PUBLISHED);
    await h.tick('2026-12-19T00:00:00Z');
    expect(h.provider.withinCalls.slice(PUBLISHED)).toEqual([RANGE, '169.150.104.0/21']);
    const gone = (await h.repos.watchedPrefixes.list(CAMPAIGN)).find((w) => w.prefix === '52.129.97.0/24')!;
    expect(gone.active).toBe(false);
    h.provider.routeCalls.length = 0;
    await h.tick('2026-12-19T00:15:00Z');
    expect(h.provider.routeCalls).not.toContain('52.129.97.0/24');
  });

  it('a failed lookup keeps the rows and is retried on a later baseline tick', async () => {
    await h.bootstrap();
    h.provider.withinErrors = [new Error('HTTP 500')];
    await h.tick('2026-12-19T00:00:00Z');
    const rows = await h.repos.watchedPrefixes.list(CAMPAIGN);
    expect(rows.filter((w) => w.active)).toHaveLength(PUBLISHED + WITHIN.length - 1);
    const before = h.provider.withinCalls.length;
    await h.tick('2026-12-19T00:01:00Z');
    expect(h.provider.withinCalls.length).toBe(before);
    await h.tick('2026-12-19T00:15:00Z');
    // The failed range is the oldest now, so it goes first.
    expect(h.provider.withinCalls.slice(before)).toEqual([RANGE, '167.234.48.0/20']);
  });

  it('caps discovered prefixes per range', async () => {
    const many = Array.from({ length: MAX_DISCOVERED_PER_RANGE + 10 }, (_, i) => `52.129.${96 + (i >> 4)}.${(i & 15) * 16}/28`);
    h.provider.within.set(RANGE, [RANGE, ...many]);
    await h.tick('2026-12-18T00:00:00Z');
    const discovered = (await h.repos.watchedPrefixes.list(CAMPAIGN)).filter((w) => w.origin === 'discovered');
    expect(discovered).toHaveLength(MAX_DISCOVERED_PER_RANGE);
  });
});

describe('region mapping', () => {
  async function addTarget(repos: Repositories, id: string, regionId: string, host: string) {
    const t: Target = {
      id,
      campaignId: CAMPAIGN,
      regionId,
      host,
      probeType: 'mtr',
      protocol: 'TCP',
      port: 3478,
      enabled: true,
      state: 'active',
      label: null,
      notes: null,
      overrideReason: null,
      baselineEpoch: 0,
      stateChangedAt: '2026-12-18T00:00:00Z',
      createdAt: '2026-12-18T00:00:00Z',
      updatedAt: '2026-12-18T00:00:00Z',
    };
    await repos.targets.insertIfAbsent(t);
  }

  it('maps a prefix to the region whose ASN appears in its paths', async () => {
    h.provider.overrides.set('52.129.100.0/24', { campaignAsnPresent: true, campaignAsnsSeen: [402871] });
    await h.tick('2026-12-18T00:00:00Z');
    const row = (await h.repos.watchedPrefixes.list(CAMPAIGN)).find((w) => w.prefix === '52.129.100.0/24')!;
    expect(row.regionId).toBe(SEOUL);
    const state = await h.repos.bgpStates.latest('52.129.100.0/24');
    expect(state?.regionId).toBe(SEOUL);
    const others = (await h.repos.watchedPrefixes.list(CAMPAIGN)).filter((w) => w.prefix !== '52.129.100.0/24');
    expect(others.every((w) => w.regionId === null)).toBe(true);
  });

  it('maps a prefix to the region of a target address inside it; two regions leave it unassigned', async () => {
    await addTarget(h.repos, 't-ip-1', SEOUL, '52.129.97.10');
    await h.bootstrap();
    let rows = await h.repos.watchedPrefixes.list(CAMPAIGN);
    expect(rows.find((w) => w.prefix === '52.129.97.0/24')!.regionId).toBe(SEOUL);
    expect(rows.find((w) => w.prefix === RANGE)!.regionId).toBe(SEOUL);
    expect(rows.find((w) => w.prefix === '52.129.96.0/24')!.regionId).toBeNull();

    await addTarget(h.repos, 't-ip-2', SYDNEY, '52.129.96.10');
    await h.tick('2026-12-19T00:00:00Z');
    rows = await h.repos.watchedPrefixes.list(CAMPAIGN);
    expect(rows.find((w) => w.prefix === RANGE)!.regionId).toBeNull();
    expect(rows.find((w) => w.prefix === '52.129.96.0/24')!.regionId).toBe(SYDNEY);
  });
});

/** Every prefix the poller considers: active watch-list rows plus the published ranges. */
async function candidates(h: Harness): Promise<Set<string>> {
  const rows = (await h.repos.watchedPrefixes.list(CAMPAIGN)).filter((w) => w.active).map((w) => w.prefix);
  const campaign = await h.repos.campaigns.get(CAMPAIGN);
  return new Set([...rows, ...campaign!.publishedRanges.map((r) => r.prefix)]);
}

describe('poller', () => {
  it('polls every watched prefix at baseline, stores a state and emits bgp.ingested for each', async () => {
    const [report] = await h.tick('2026-12-18T00:00:00Z');
    const watched = PUBLISHED + WITHIN.length - 1;
    expect(report).toMatchObject({ due: watched, polled: watched, stored: watched, failed: 0 });
    const msgs = h.bus.ofType('bgp.ingested');
    expect(msgs).toHaveLength(watched);
    for (const m of msgs) {
      expect(parseMessage(m).ok).toBe(true);
      expect(m).toMatchObject({ kind: 'state', campaignId: CAMPAIGN, id: `bgp:state:${m.bgpStateId}` });
      const state = await h.repos.bgpStates.get(m.bgpStateId!);
      expect(state?.prefix).toBe(m.prefix);
      expect(state?.rawKey).toMatch(/^bgp-state\/2026\/12\/18\//);
    }
  });

  it('a repeated tick stores nothing new (same data time)', async () => {
    await h.tick('2026-12-18T00:00:00Z');
    const n = h.bus.sent.length;
    const [again] = await h.tick('2026-12-18T00:00:00Z');
    expect(again).toMatchObject({ stored: 0 });
    expect(h.bus.sent.length).toBe(n);
  });

  it('follows the cadence settings: 15 min baseline, 1 min window, 5 min settle', async () => {
    const regionPrefix = '52.129.100.0/24';
    // One prefix carries the Seoul ASN; every other prefix carries the ASN of a region (Sydney)
    // that stays in baseline throughout, so the mapping survives watch-list refreshes.
    const all = [...WITHIN, '169.150.104.0/21', '167.234.48.0/20', '136.245.64.0/18', '164.152.64.0/22', '158.94.160.0/22'];
    for (const p of all) h.provider.overrides.set(p, { campaignAsnPresent: true, campaignAsnsSeen: [p === regionPrefix ? 402871 : 402875] });
    await h.bootstrap();
    const rows = await h.repos.watchedPrefixes.list(CAMPAIGN);
    expect(rows.map((w) => w.regionId === SEOUL)).toEqual(rows.map((w) => w.prefix === regionPrefix));
    expect(rows.filter((w) => w.regionId === SYDNEY)).toHaveLength(rows.length - 1);

    const callsAt = async (at: string) => {
      h.provider.routeCalls.length = 0;
      await h.tick(at);
      return [...h.provider.routeCalls];
    };
    // Baseline: only on quarter hours.
    expect(await callsAt('2026-12-18T00:31:00Z')).toEqual([]);
    expect((await callsAt('2026-12-18T00:45:00Z')).length).toBe(PUBLISHED + WITHIN.length - 1);
    // Window watch (Seoul 17:00-19:00, margin 60 min): every minute for Seoul only.
    expect(await callsAt('2027-01-09T16:01:00Z')).toEqual([regionPrefix]);
    expect(await callsAt('2027-01-09T20:00:00Z')).toContain(regionPrefix);
    // Settle (after window end + margin): every 5 minutes.
    expect(await callsAt('2027-01-09T20:01:00Z')).toEqual([]);
    expect(await callsAt('2027-01-09T20:05:00Z')).toEqual([regionPrefix]);
    // Back to baseline after settle hours.
    expect(await callsAt('2027-01-10T19:05:00Z')).toEqual([]);
  });

  it('unassigned prefixes follow the fastest mode in effect', async () => {
    await h.tick('2026-12-18T00:00:00Z');
    h.provider.routeCalls.length = 0;
    await h.tick('2027-01-09T16:01:00Z');
    expect(h.provider.routeCalls.length).toBe(PUBLISHED + WITHIN.length - 1);
  });

  it(`polls at most ${MAX_POLLS_PER_TICK} prefixes per tick, and spreads the excess over the next minutes`, async () => {
    const many = Array.from({ length: 40 }, (_, i) => `52.129.${96 + (i >> 4)}.${(i & 15) * 16}/28`);
    h.provider.within.set(RANGE, [RANGE, ...many]);
    const [first] = await h.tick('2026-12-18T00:00:00Z');
    expect(h.provider.routeCalls).toHaveLength(MAX_POLLS_PER_TICK);
    expect(first?.skippedOverCap).toBe(0);
    const watched = await candidates(h);
    expect(watched.size).toBe(PUBLISHED + 40);
    // The rest of the period's prefixes poll on the next minute; nothing is left out.
    await h.tick('2026-12-18T00:01:00Z');
    expect(new Set(h.provider.routeCalls)).toEqual(watched);
    // And the next period polls the same split again.
    h.provider.routeCalls.length = 0;
    await h.tick('2026-12-18T00:15:00Z');
    expect(h.provider.routeCalls).toHaveLength(MAX_POLLS_PER_TICK);
    await h.tick('2026-12-18T00:16:00Z');
    expect(new Set(h.provider.routeCalls)).toEqual(watched);
  });

  it('rotates the cap when every prefix is due every minute, so none is starved', async () => {
    const many = Array.from({ length: 70 }, (_, i) => `52.129.${96 + (i >> 4)}.${(i & 15) * 16}/28`);
    h.provider.within.set(RANGE, [RANGE, ...many]);
    await h.tick('2026-12-18T00:00:00Z');
    const watched = [...(await candidates(h))];
    expect(watched.length).toBeGreaterThan(2 * MAX_POLLS_PER_TICK);
    // Window watch: unassigned prefixes follow the one-minute cadence.
    h.provider.routeCalls.length = 0;
    const ticks = Math.ceil(watched.length / MAX_POLLS_PER_TICK);
    for (let i = 0; i < ticks; i++) {
      const [r] = await h.tick(new Date(Date.parse('2027-01-09T16:01:00Z') + i * 60_000).toISOString());
      expect(r?.polled).toBe(MAX_POLLS_PER_TICK);
      expect(r?.skippedOverCap).toBe(watched.length - MAX_POLLS_PER_TICK);
    }
    expect(new Set(h.provider.routeCalls)).toEqual(new Set(watched));
  });

  it('on 429 stops the tick, records a poll gap with the retry time, and backs off', async () => {
    await h.tick('2026-12-18T00:00:00Z');
    h.provider.routeCalls.length = 0;
    h.provider.routeErrors = [undefined, rateLimited('2026-12-18T00:17:00.000Z')];
    const [r1] = await h.tick('2026-12-18T00:15:00Z');
    expect(r1?.rateLimitedUntil).toBe('2026-12-18T00:17:00.000Z');
    expect(h.provider.routeCalls.length).toBeLessThanOrEqual(1 + 6);
    let gap = await h.repos.coverageGaps.openGap('poll');
    expect(parseRateLimit(gap)).toEqual({ backoffSeconds: 120, retryAt: '2026-12-18T00:17:00.000Z' });

    // Paused until the retry time, even on a due tick.
    h.provider.routeCalls.length = 0;
    await h.tick('2026-12-18T00:16:00Z');
    expect(h.provider.routeCalls).toEqual([]);

    // Limited again after the pause: the back-off doubles.
    h.provider.routeErrors = [rateLimited(null)];
    await h.tick('2026-12-18T00:30:00Z');
    gap = await h.repos.coverageGaps.openGap('poll');
    expect(parseRateLimit(gap)?.backoffSeconds).toBe(240);

    // A successful poll closes the gap.
    await h.tick('2026-12-18T00:45:00Z');
    expect(await h.repos.coverageGaps.openGap('poll')).toBeNull();
    const gaps = await h.repos.coverageGaps.listForRange({ from: '2026-12-18T00:00:00Z', to: '2026-12-18T01:00:00Z' }, 'poll');
    expect(gaps.map((g) => [g.startedAt, g.endedAt])).toEqual([
      ['2026-12-18T00:15:00.000Z', '2026-12-18T00:30:00.000Z'],
      ['2026-12-18T00:30:00.000Z', '2026-12-18T00:45:00.000Z'],
    ]);
  });

  it('back-off is capped', () => {
    const tick = new Date('2027-01-09T17:00:00Z');
    expect(nextBackoff(tick, null, null).backoffSeconds).toBe(60);
    expect(nextBackoff(tick, null, { backoffSeconds: 1500 }).backoffSeconds).toBe(1800);
  });

  it('a tick where every poll fails records a poll gap', async () => {
    h.provider.routeErrors = Array(20).fill(new Error('HTTP 502'));
    await h.tick('2026-12-18T00:00:00Z');
    expect((await h.repos.coverageGaps.openGap('poll'))?.reason).toMatch(/^poll failed: Error: HTTP 502/);
  });

  it('does nothing without a poll provider', async () => {
    h.ctx.providers = NO_PROVIDERS;
    expect(await pollTick(h.ctx, new Date('2026-12-18T00:00:00Z'))).toEqual([]);
  });

  it('D1 queries per invocation stay bounded', async () => {
    await h.bootstrap();
    const prefixes = PUBLISHED + WITHIN.length - 1;
    const count = async (at: string) => {
      h.queries.n = 0;
      await h.tick(at);
      return h.queries.n;
    };
    // Settings are cached by this test's reader; in the worker each invocation reads them once (+1).
    expect(await count('2026-12-18T00:31:00Z')).toBeLessThanOrEqual(4); // campaigns, regions, open gap, watched list
    // + open gap, watched list, and per prefix: latest + insert + sightings (no ASN seen: one statement)
    expect(await count('2026-12-18T00:45:00Z')).toBeLessThanOrEqual(4 + 3 * prefixes);
    // + targets, samples, re-list, and per refreshed range: latest + upsert per prefix, deactivate
    const refreshed = WITHIN.length + 1;
    // (the origin scan finds nothing here, so it adds no queries)
    expect(await count('2026-12-19T00:00:00Z')).toBeLessThanOrEqual(4 + 3 * prefixes + 3 + 2 * refreshed + MAX_REFRESH_RANGES_PER_TICK);
  });
});

describe('campaign ASN sightings', () => {
  it('records each region ASN seen on a prefix and when it stops being seen', async () => {
    await h.bootstrap();
    const p = '52.129.100.0/24';
    h.provider.overrides.set(p, { campaignAsnPresent: true, campaignAsnsSeen: [402871], origins: [{ asn: 402871, peerShare: 0.6 }, { asn: 16509, peerShare: 0.4 }] });
    await h.tick('2026-12-18T00:45:00Z');
    expect(await h.repos.asnSightings.list([402871], 10)).toEqual([
      { asn: 402871, prefix: p, regionId: SEOUL, firstSeenAt: '2026-12-18T00:45:00.000Z', liveSince: '2026-12-18T00:45:00.000Z', lastSeenAt: '2026-12-18T00:45:00.000Z', asOrigin: true, everAsOrigin: true, peerShare: 0.6, goneAt: null },
    ]);
    h.provider.overrides.delete(p);
    await h.tick('2026-12-18T01:00:00Z');
    expect((await h.repos.asnSightings.list([402871], 10))[0]).toMatchObject({ lastSeenAt: '2026-12-18T00:45:00.000Z', goneAt: '2026-12-18T01:00:00.000Z' });
  });

  it('a failed sighting write keeps the poll', async () => {
    h.ctx.repos = { ...h.repos, asnSightings: { recordPoll: () => Promise.reject(new Error('d1 down')), list: async () => [] } };
    const [r] = await h.tick('2026-12-18T00:00:00Z');
    expect(r!.stored).toBeGreaterThan(0);
    expect(r!.failed).toBe(0);
  });
});

describe('origin scan', () => {
  const ASNS = [402867, 402868, 402869];
  const regions = ASNS.map((asn) => ({ asn, enabled: true }));

  it('rotates through the region ASNs, perTick per baseline period', () => {
    const at = (m: number) => new Date(Date.UTC(2026, 11, 18, 0, m));
    const seen = [0, 15, 30].map((m) => originScanAsns(regions, at(m), 2, 15));
    expect(new Set(seen.flat())).toEqual(new Set(ASNS));
    expect(seen.every((s) => s.length === 2)).toBe(true);
    expect(originScanAsns(regions, at(0), 0, 15)).toEqual([]);
    expect(originScanAsns(regions, at(0), 5, 15)).toHaveLength(3);
    expect(originScanAsns([{ asn: 1, enabled: false }], at(0), 2, 15)).toEqual([]);
  });

  it('watches prefixes a region ASN originates outside the published ranges, and drops them when it stops', async () => {
    await h.bootstrap();
    const outside = '198.51.100.0/24';
    // Every region ASN originates the outside prefix plus a prefix already watched in a published range.
    for (const asn of [402871, 402874]) h.provider.originated.set(asn, asn === 402871 ? [outside, WITHIN[1]!, RANGE] : []);
    h.ctx.settings = { ...h.ctx.settings, all: async () => ({ ...(await createSettingsReader(h.repos.settings).all()), 'bgp.origin_scan.asns_per_tick': 30 }) } as typeof h.ctx.settings;
    const [r] = await h.tick('2026-12-18T00:45:00Z');
    expect(r!.originScan.length).toBeGreaterThan(20);
    const watched = await h.repos.watchedPrefixes.list(CAMPAIGN);
    expect(watched.find((w) => w.prefix === outside)).toMatchObject({ parentRange: outside, origin: 'discovered', regionId: SEOUL, active: true });
    expect(watched.find((w) => w.prefix === WITHIN[1])!.parentRange).toBe(RANGE);
    expect(h.provider.routeCalls).toContain(outside);

    // Still showing a region ASN on its latest poll: kept even when no scan finds it.
    h.provider.overrides.set(outside, { campaignAsnPresent: true, campaignAsnsSeen: [402871] });
    await h.tick('2026-12-18T01:00:00Z');
    h.provider.originated.set(402871, []);
    await h.tick('2026-12-18T01:15:00Z');
    expect((await h.repos.watchedPrefixes.list(CAMPAIGN)).find((w) => w.prefix === outside)!.active).toBe(true);
    // Neither found nor showing a region ASN: dropped.
    h.provider.overrides.delete(outside);
    await h.tick('2026-12-18T01:30:00Z');
    await h.tick('2026-12-18T01:45:00Z');
    expect((await h.repos.watchedPrefixes.list(CAMPAIGN)).find((w) => w.prefix === outside)!.active).toBe(false);
  });

  it('skips prefixes inside a published range, caps prefixes per ASN, and polls scan rows at baseline cadence', async () => {
    await h.bootstrap();
    const many = Array.from({ length: 20 }, (_, i) => `198.51.${i}.0/24`);
    h.provider.originated.set(402871, ['52.129.96.128/25', ...many]);
    h.ctx.settings = {
      ...h.ctx.settings,
      all: async () => ({ ...(await createSettingsReader(h.repos.settings).all()), 'bgp.origin_scan.asns_per_tick': 30, 'bgp.origin_scan.max_prefixes_per_asn': 5 }),
    } as typeof h.ctx.settings;
    await h.tick('2026-12-18T00:45:00Z');
    const scanRows = (await h.repos.watchedPrefixes.list(CAMPAIGN)).filter((w) => w.parentRange === w.prefix && w.origin === 'discovered');
    expect(scanRows.map((w) => w.prefix)).toEqual(many.slice(0, 5).sort());
    expect((await h.repos.watchedPrefixes.list(CAMPAIGN)).some((w) => w.prefix === '52.129.96.128/25')).toBe(false);
    // Seoul in its window polls every minute; its scan rows wait for the baseline period.
    h.provider.routeCalls.length = 0;
    await h.tick('2027-01-09T17:01:00Z');
    expect(h.provider.routeCalls.some((p) => many.includes(p))).toBe(false);
  });

  it('a failed lookup changes nothing and a rate limit pauses polling', async () => {
    await h.bootstrap();
    h.ctx.settings = { ...h.ctx.settings, all: async () => ({ ...(await createSettingsReader(h.repos.settings).all()), 'bgp.origin_scan.asns_per_tick': 2 }) } as typeof h.ctx.settings;
    h.provider.originErrors = [new Error('boom'), rateLimited('2026-12-18T00:50:00Z')];
    const before = await h.repos.watchedPrefixes.list(CAMPAIGN);
    const [r] = await h.tick('2026-12-18T00:45:00Z');
    expect(r!.rateLimitedUntil).not.toBeNull();
    expect(r!.polled).toBe(0);
    expect(await h.repos.watchedPrefixes.list(CAMPAIGN)).toEqual(before);
  });
});

describe('arming the stream listener', () => {
  it('arms each campaign hourly when the worker offers the listener client', async () => {
    const requests: { name: string; body: unknown }[] = [];
    const client = {
      fetch: async (name: string, req: Request) => {
        requests.push({ name, body: await req.json() });
        return new Response('{}');
      },
    };
    const ctx = Object.assign(h.ctx, { durables: { streamListener: client } });
    expect(await armListeners(ctx, new Date('2026-12-18T00:01:00Z'))).toBe(0);
    expect(await armListeners(ctx, new Date('2026-12-18T01:00:00Z'))).toBe(1);
    expect(requests).toEqual([{ name: CAMPAIGN, body: { campaignId: CAMPAIGN } }]);
  });

  it('is a no-op without the client, and the module cron never throws', async () => {
    expect(await armListeners(h.ctx, new Date('2026-12-18T01:00:00Z'))).toBe(0);
    h.provider.routeErrors = [new Error('boom')];
    await expect(module.onCron!(h.ctx, new Date('2026-12-18T00:00:00Z'))).resolves.toBeUndefined();
    expect(module.name).toBe('bgp');
  });
});

