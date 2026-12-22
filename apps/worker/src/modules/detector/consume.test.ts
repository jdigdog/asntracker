import { LookupFailedError, asHash, ipHash, makeMessage, type Asn, type Hop, type ModuleContext, type OriginLookup, type QueueMessage, type Repositories, type SampleInput } from '@routemon/contracts';
import { loadScenario } from '@routemon/contracts/fixtures';
import { FakeBus, NO_PROVIDERS, captureLogger, createTestContext, createTestDb, fixedClock, type TestDatabase } from '@routemon/contracts/testing';
import { createRepositories, createSettingsReader, loadSeed } from '@routemon/storage';
import { beforeEach, describe, expect, it } from 'vitest';
import { LOSS_BASELINE_SINCE_KEY, slotOf } from './baseline-jobs';
import { resetLookupBudgets } from './budgets';
import { asPathShiftPath } from './consume';
import { createDetectorModule, runtimeEnricher } from './index';
import { baseline as baselineRow, countingDb, path as pathRow, type HopSpec, hops as buildHops } from './testing';

/**
 * Consumer and cron behaviour against the real repositories on an in-memory database. The
 * world is the synthetic scenario seed: one region, one target, three sources.
 */

const { scenario } = loadScenario() as unknown as { scenario: { seed: { campaign: { id: string } }; targetId: string } };
const CAMPAIGN = scenario.seed.campaign.id;
const TARGET = scenario.targetId;
const SEED_AT = '2027-01-01T00:00:00Z';
const ADDR = '192.0.2.10';
const OLD = 64496;
const NEW = 64500;
const NORMAL: HopSpec[] = [['203.0.113.1', 64501], ['203.0.113.33', 64502], [null, null], [null, null], [ADDR, OLD]];
const SHIFTED: HopSpec[] = [['203.0.113.1', 64501], ['203.0.113.65', 64503], [null, null], [null, null], [ADDR, OLD]];
const DEAD_END: HopSpec[] = [['203.0.113.1', 64501], ['203.0.113.33', 64502], [null, null], [null, null], [null, null]];

interface World {
  db: TestDatabase;
  repos: Repositories;
  counter: { n: number };
  bus: FakeBus;
  clock: ReturnType<typeof fixedClock>;
  sources: string[];
  regionId: string;
  module: ReturnType<typeof createDetectorModule>;
  logs: ReturnType<typeof captureLogger>;
  ctx(): ModuleContext;
  add(source: string, at: string, spec: HopSpec[], opts?: { lossPct?: number; rttMs?: number; status?: SampleInput['status']; mode?: SampleInput['mode'] }): Promise<QueueMessage>;
  deliver(m: QueueMessage, ctx?: ModuleContext): Promise<number>;
  tick(at: string): Promise<number>;
  events(): Record<string, unknown>[];
}

interface WorldOptions {
  /** Origin table for the runtime's routing-table lookup (enrichment on); absent means off. */
  origins?: (address: string, at: string) => Asn | null;
  /** A whole OriginLookup instead of a table, for failure and budget tests. */
  lookup?: OriginLookup;
  /** Turns enrichment on and off between deliveries (the runtime has no lookup while off). */
  switch?: { on: boolean };
}

async function world(options: WorldOptions = {}): Promise<World> {
  const db = createTestDb();
  const counted = countingDb(db);
  const repos = createRepositories(counted);
  const bus = new FakeBus();
  const clock = fixedClock(SEED_AT);
  await loadSeed(repos, scenario.seed, { now: SEED_AT });
  // learned() gives each pair 24 samples; the default (48) is two days of hourly rounds.
  await repos.settings.set('detect.baseline.min_enriched_samples', 12, 'test', SEED_AT);
  const target = (await repos.targets.get(TARGET))!;
  const sources = (await repos.sources.list(CAMPAIGN)).map((s) => s.id).sort();
  // Enrichment goes through the registered module's runtime enricher, with a fake provider.
  const lookup: OriginLookup | null = options.lookup ?? (options.origins ? { originAt: async (a, t) => options.origins!(a, t) } : null);
  const module = createDetectorModule({ enricher: runtimeEnricher });
  const logs = captureLogger();
  const ctx = () => createTestContext({ repos, settings: createSettingsReader(repos.settings), bus, clock, log: logs, providers: { ...NO_PROVIDERS, origins: options.switch && !options.switch.on ? null : lookup } });
  let round = 0;
  return {
    db,
    repos,
    counter: counted.counter,
    bus,
    clock,
    sources,
    regionId: target.regionId,
    module,
    logs,
    ctx,
    async add(source, at, spec, opts = {}) {
      round += 1;
      const status = opts.status ?? 'ok';
      const h: Hop[] = buildHops(spec, { lossPct: opts.lossPct ?? 0, rttMs: opts.rttMs ?? 10 });
      const reached = status === 'ok' ? h[h.length - 1]!.address === ADDR : null;
      let pathId: number | null = null;
      if (status === 'ok') {
        pathId = (await repos.paths.insertIfAbsent({ ipHash: await ipHash(h), asHash: await asHash(h), hops: h, hopCount: h.length, firstSeenAt: at, enrichedAt: null })).id;
      }
      const s: SampleInput = {
        measurementId: `m-${round}`,
        sourceId: source,
        targetId: TARGET,
        regionId: target.regionId,
        mode: opts.mode ?? 'baseline',
        scheduledAt: at,
        measuredAt: at,
        status,
        pathId,
        resolvedAddress: ADDR,
        reached,
        lossPct: status !== 'ok' ? null : reached ? (opts.lossPct ?? 0) : 100,
        rttAvgMs: status === 'ok' && reached ? (opts.rttMs ?? 10) : null,
        rttWorstMs: null,
        probe: { asn: 64501, city: null, country: 'ZZ', network: null },
        rawKey: null,
      };
      const ins = await repos.samples.insertIfAbsent(s);
      return makeMessage('sample.ingested', { id: `sample:${ins.id}`, emittedAt: at, campaignId: CAMPAIGN, sampleId: ins.id, targetId: TARGET, sourceId: source, regionId: target.regionId, pathId });
    },
    async deliver(m, c = ctx()) {
      clock.set(m.emittedAt);
      const before = counted.counter.n;
      if (m.type === 'sample.ingested') await module.handlers!['sample.ingested']!(m, c);
      if (m.type === 'bgp.ingested') await module.handlers!['bgp.ingested']!(m, c);
      return counted.counter.n - before;
    },
    async tick(at) {
      clock.set(at);
      const before = counted.counter.n;
      await module.onCron!(ctx(), new Date(at));
      return counted.counter.n - before;
    },
    events: () => db.sqlite.prepare('SELECT * FROM events ORDER BY occurred_at, id').all() as Record<string, unknown>[],
  };
}

// Lookup budgets are per isolate (module scope); every test starts with fresh windows.
beforeEach(() => resetLookupBudgets());

const hour = (h: number) => new Date(Date.parse(SEED_AT) + h * 3_600_000).toISOString().replace('.000Z', 'Z');

/** 24 hourly rounds from every source on the normal path, then promotion at hour 24. */
async function learned(w: World, opts: { lossPct?: (h: number) => number } = {}) {
  for (let h = 0; h < 24; h++) for (const s of w.sources) await w.deliver(await w.add(s, hour(h), NORMAL, { lossPct: opts.lossPct?.(h) ?? 0 }));
  await w.tick(hour(24));
}

describe('learning targets', () => {
  it('raise nothing, even when unreachable or lossy', async () => {
    const w = await world();
    await w.deliver(await w.add(w.sources[0]!, hour(0), NORMAL));
    await w.deliver(await w.add(w.sources[0]!, hour(1), DEAD_END));
    await w.deliver(await w.add(w.sources[0]!, hour(2), SHIFTED, { lossPct: 50 }));
    expect(w.events()).toEqual([]);
  });

  it('are promoted after targets.learning_hours with a baseline for every pair', async () => {
    const w = await world();
    await learned(w);
    expect((await w.repos.targets.get(TARGET))!.state).toBe('active');
    for (const s of w.sources) {
      const b = (await w.repos.baselines.get(s, TARGET, 0))!;
      expect(b.sampleCount).toBe(24);
      expect(b.asHashes).toHaveLength(1);
      expect(b.frozen).toBe(false);
    }
  });

  it('build baselines only from samples within detect.baseline.lookback_days', async () => {
    const w = await world();
    await w.repos.settings.set('detect.baseline.lookback_days', 1, 'test', SEED_AT);
    // Two days before the learning period, on another path: outside the lookback.
    for (const h of [-48, -47]) await w.deliver(await w.add(w.sources[0]!, hour(h), SHIFTED));
    await learned(w);
    const b = (await w.repos.baselines.get(w.sources[0]!, TARGET, 0))!;
    expect(b.sampleCount).toBe(24);
    expect(b.asHashes).toHaveLength(1);
  });

  it('are not promoted early', async () => {
    const w = await world();
    await w.tick(hour(23));
    expect((await w.repos.targets.get(TARGET))!.state).toBe('learning');
  });
});

describe('sample.ingested', () => {
  let w: World;
  beforeEach(async () => {
    w = await world();
    await learned(w);
  });

  it('opens an incident on UNREACHABLE and closes it after the quiet period with a summary', async () => {
    const src = w.sources[0]!;
    await w.deliver(await w.add(src, hour(25), DEAD_END));
    const events = w.events();
    expect(events.map((e) => e.type)).toEqual(['UNREACHABLE']);
    expect(w.bus.ofType('incident.opened')).toHaveLength(1);
    await w.deliver(await w.add(src, hour(25.1), NORMAL));
    await w.tick(hour(25.1));
    expect(w.bus.ofType('incident.closed')).toHaveLength(0);
    await w.tick(new Date(Date.parse(hour(25)) + 11 * 60_000).toISOString());
    const closed = w.bus.ofType('incident.closed');
    expect(closed).toHaveLength(1);
    expect(closed[0]!.summary).toMatchObject({ openedAt: hour(25), durationMinutes: 10, impactObserved: true, eventCounts: { UNREACHABLE: 1 } });
    expect(closed[0]!.summary.sourcesAffected[0]).toMatchObject({ sourceId: src, peakLossPct: 100, durationMinutes: 6 });
  });

  it('raises AS_PATH_SHIFT once per new path and never for the baseline path', async () => {
    const src = w.sources[1]!;
    for (const [h, spec] of [[25, SHIFTED], [26, NORMAL], [27, SHIFTED], [28, NORMAL]] as const) await w.deliver(await w.add(src, hour(h), spec));
    expect(w.events().map((e) => [e.type, e.occurred_at])).toEqual([['AS_PATH_SHIFT', hour(25)]]);
  });

  it('never raises LOSS for silent hops in front of the target, across the whole mesh', async () => {
    for (let h = 25; h < 30; h++) for (const s of w.sources) await w.deliver(await w.add(s, hour(h), NORMAL));
    expect(w.events()).toEqual([]);
  });

  it('treats probe failures as no reading: neither loss nor unreachable', async () => {
    await w.deliver(await w.add(w.sources[0]!, hour(25), NORMAL, { status: 'probe_offline' }));
    await w.deliver(await w.add(w.sources[0]!, hour(26), NORMAL, { status: 'unresolved_target' }));
    expect(w.events()).toEqual([]);
  });

  it('is idempotent per message: the same delivery twice writes one event and one incident', async () => {
    const m = await w.add(w.sources[0]!, hour(25), DEAD_END);
    await w.deliver(m);
    await w.deliver(m);
    expect(w.events()).toHaveLength(1);
    expect(w.db.sqlite.prepare('SELECT COUNT(*) AS n FROM incidents').get()).toEqual({ n: 1 });
  });

  it('repairs an event left without an incident by a failed delivery', async () => {
    const m = await w.add(w.sources[0]!, hour(25), DEAD_END);
    const failing = w.ctx();
    const incidents = new Proxy(failing.repos.incidents, {
      get: (target, key) => (key === 'open' ? async () => Promise.reject(new Error('D1 unavailable')) : Reflect.get(target, key).bind(target)),
    });
    const repos = { ...failing.repos, incidents };
    await expect(w.deliver(m, { ...failing, repos })).rejects.toThrow('D1 unavailable');
    expect(w.events()[0]!.incident_id).toBeNull();
    await w.deliver(m);
    expect(w.events()[0]!.incident_id).not.toBeNull();
    expect(w.bus.ofType('incident.opened')).toHaveLength(1);
  });

  it('sends incident.opened on redelivery when the first send failed', async () => {
    const m = await w.add(w.sources[0]!, hour(25), DEAD_END);
    const failing = w.ctx();
    const bus = { ...failing.bus, send: async () => Promise.reject(new Error('queue unavailable')), sendBatch: failing.bus.sendBatch.bind(failing.bus) };
    await expect(w.deliver(m, { ...failing, bus })).rejects.toThrow('queue unavailable');
    expect(w.events()[0]!.incident_id).toBeNull();
    await w.deliver(m);
    expect(w.events()[0]!.incident_id).not.toBeNull();
    expect(w.bus.ofType('incident.opened')).toHaveLength(1);
  });

  it('closes the other incidents when one of them fails to close', async () => {
    const [a, b] = w.sources;
    await w.deliver(await w.add(a!, hour(25), DEAD_END));
    await w.deliver(await w.add(b!, hour(26), DEAD_END));
    const ids = (w.db.sqlite.prepare('SELECT id FROM incidents ORDER BY opened_at').all() as { id: string }[]).map((r) => r.id);
    expect(ids).toHaveLength(2);
    const at = hour(27);
    w.clock.set(at);
    const c = w.ctx();
    const incidents = new Proxy(c.repos.incidents, {
      get: (target, key) =>
        key === 'close'
          ? async (id: string, ...rest: unknown[]) => (id === ids[0] ? Promise.reject(new Error('close failed')) : (target.close as (...x: unknown[]) => Promise<void>).call(target, id, ...rest))
          : Reflect.get(target, key).bind(target),
    });
    await w.module.onCron!({ ...c, repos: { ...c.repos, incidents } }, new Date(at));
    const status = Object.fromEntries((w.db.sqlite.prepare('SELECT id, status FROM incidents').all() as { id: string; status: string }[]).map((r) => [r.id, r.status]));
    expect(status[ids[0]!]).toBe('open');
    expect(status[ids[1]!]).toBe('closed');
    await w.tick(hour(27.1));
    expect((w.db.sqlite.prepare("SELECT COUNT(*) AS n FROM incidents WHERE status = 'closed'").get() as { n: number }).n).toBe(2);
  });

  it('groups events of the region within group_minutes into one incident, and splits after a gap', async () => {
    const [a, b] = w.sources;
    await w.deliver(await w.add(a!, hour(25), DEAD_END));
    await w.deliver(await w.add(b!, new Date(Date.parse(hour(25)) + 4 * 60_000).toISOString(), DEAD_END));
    await w.deliver(await w.add(a!, new Date(Date.parse(hour(25)) + 30 * 60_000).toISOString(), NORMAL));
    await w.deliver(await w.add(a!, new Date(Date.parse(hour(25)) + 31 * 60_000).toISOString(), DEAD_END));
    const incidents = w.events().map((e) => e.incident_id);
    expect(incidents[0]).toBe(incidents[1]);
    expect(incidents[2]).not.toBe(incidents[0]);
  });
});

describe('LOSS baseline cutoff (coarse first-round readings)', () => {
  // The first 6 rounds read 66.7% (3 packets per hop), later rounds 0%.
  const coarse = (h: number) => (h < 6 ? 66.7 : 0);

  it('without detect.loss.baseline_since the coarse readings raise the threshold', async () => {
    const w = await world();
    await learned(w, { lossPct: coarse });
    expect((await w.repos.baselines.get(w.sources[0]!, TARGET, 0))!.lossPct.p95).toBe(66.7);
    await w.deliver(await w.add(w.sources[0]!, hour(25), NORMAL, { lossPct: 33.3 }));
    expect(w.events()).toEqual([]);
  });

  it('with the cutoff set they are left out, and 33.3% loss is LOSS', async () => {
    const w = await world();
    await w.repos.settings.set(LOSS_BASELINE_SINCE_KEY, hour(6), 'test', SEED_AT);
    await learned(w, { lossPct: coarse });
    const b = (await w.repos.baselines.get(w.sources[0]!, TARGET, 0))!;
    expect(b.lossPct.p95).toBe(0);
    expect(b.sampleCount).toBe(24);
    await w.deliver(await w.add(w.sources[0]!, hour(25), NORMAL, { lossPct: 33.3 }));
    expect(w.events().map((e) => e.type)).toEqual(['LOSS']);
  });

  it('ignores an invalid cutoff', async () => {
    const w = await world();
    await w.repos.settings.set(LOSS_BASELINE_SINCE_KEY, 'yesterday', 'test', SEED_AT);
    await learned(w, { lossPct: coarse });
    expect((await w.repos.baselines.get(w.sources[0]!, TARGET, 0))!.lossPct.p95).toBe(66.7);
  });
});

describe('enrichment in the consumer', () => {
  it('re-points a sample whose target hop origin moved, and the shift is detected on the enriched path', async () => {
    const flip = Date.parse(hour(24.5));
    const w = await world({ origins: (a, t) => (a === ADDR ? (Date.parse(t) < flip ? OLD : NEW) : null) });
    await learned(w);
    // The probe still reports the old origin for the target hop.
    const m = await w.add(w.sources[0]!, hour(25), NORMAL);
    await w.deliver(m);
    const s = (await w.repos.samples.get((m as { sampleId: number }).sampleId))!;
    const p = (await w.repos.paths.get(s.pathId!))!;
    expect(p.hops[p.hops.length - 1]!.asn).toBe(NEW);
    expect(p.id).not.toBe((m as { pathId: number }).pathId);
    expect(w.events().map((e) => e.type)).toEqual(['AS_PATH_SHIFT']);
  });
});

describe('baselines with enrichment on', () => {
  // The routing table puts the first transit hop in another ASN than the probe reports, so every
  // enriched path has another as_hash than its probe path.
  const table = (a: string): Asn | null => ({ '203.0.113.1': 64520 })[a] ?? null;
  const baselineOf = async (w: World, source: string) => (await w.repos.baselines.get(source, TARGET, 0))!;
  const enrichedHash = async () => asHash(buildHops(NORMAL.map(([a, asn]): HopSpec => [a, a === '203.0.113.1' ? 64520 : asn])));
  const probeHash = async () => asHash(buildHops(NORMAL));

  it('leave out samples whose enrichment was skipped, so probe paths do not dilute enriched ones', async () => {
    // Every third round's lookups fail: those samples keep their probe paths.
    let failing = false;
    const lookup: OriginLookup = {
      originAt: async (a) => {
        if (failing) throw new LookupFailedError('rate limited');
        return table(a);
      },
    };
    const w = await world({ lookup });
    for (let h = 0; h < 24; h++) {
      failing = h % 3 === 0;
      for (const s of w.sources) await w.deliver(await w.add(s, hour(h), NORMAL));
    }
    failing = false;
    await w.tick(hour(24));
    const b = await baselineOf(w, w.sources[0]!);
    expect(b.asHashes).toEqual([{ hash: await enrichedHash(), share: 1 }]);
    expect(b.sampleCount).toBe(24);
  });

  it('turning enrichment on over probe-path baselines raises no AS_PATH_SHIFT, before or after the daily recompute', async () => {
    const sw = { on: false };
    const w = await world({ origins: table, switch: sw });
    await learned(w);
    const source = w.sources[0]!;
    expect((await baselineOf(w, source)).asHashes).toEqual([{ hash: await probeHash(), share: 1 }]);

    // Enrichment ships. Every pair's next samples are re-pointed to an enriched path whose
    // as_hash is not in its probe-path baseline: 12 hourly rounds, the world's
    // detect.baseline.min_enriched_samples.
    sw.on = true;
    for (let h = 25; h <= 36; h++) for (const s of w.sources) await w.deliver(await w.add(s, hour(h), NORMAL));
    expect(w.events()).toEqual([]);
    expect(w.logs.entries.some((e) => e.message.includes('AS_PATH_SHIFT judged on the probe path'))).toBe(true);
    expect((await baselineOf(w, source)).pathBasis).toBe('probe');

    // The daily recompute of each pair counts enriched paths only.
    // Day 3 starts at hour 48; each pair is recomputed at its own minute of the day.
    for (const s of w.sources) await w.tick(new Date(Date.parse(hour(48)) + slotOf(s, TARGET, 1440) * 60_000).toISOString());
    expect((await baselineOf(w, source)).asHashes).toEqual([{ hash: await enrichedHash(), share: 1 }]);
    expect((await baselineOf(w, source)).pathBasis).toBe('enriched');
    for (const s of w.sources) await w.deliver(await w.add(s, hour(73), NORMAL));
    expect(w.events()).toEqual([]);

    // A real new route is still raised.
    await w.deliver(await w.add(source, hour(74), SHIFTED));
    expect(w.events().map((e) => e.type)).toEqual(['AS_PATH_SHIFT']);
  });

  it('a frozen probe-path baseline (enrichment switched on just before the freeze) raises no false shift, and still raises a real one', async () => {
    const sw = { on: false };
    const w = await world({ origins: table, switch: sw });
    await learned(w);
    sw.on = true;
    for (const s of w.sources) await w.deliver(await w.add(s, hour(24.5), NORMAL));
    await w.repos.baselines.freeze([TARGET]);
    const b = await baselineOf(w, w.sources[0]!);
    expect([b.frozen, b.pathBasis]).toEqual([true, 'probe']);
    // Every pair's route is re-pointed to an enriched as_hash outside the frozen probe set.
    for (const s of w.sources) await w.deliver(await w.add(s, hour(25), NORMAL, { mode: 'window' }));
    expect(w.events()).toEqual([]);
    // A new AS path the probe sees is raised against the frozen set, once.
    await w.deliver(await w.add(w.sources[0]!, hour(25.1), SHIFTED, { mode: 'window' }));
    await w.deliver(await w.add(w.sources[0]!, hour(25.2), SHIFTED, { mode: 'window' }));
    const events = w.events();
    expect(events.map((e) => e.type)).toEqual(['AS_PATH_SHIFT']);
    expect(JSON.parse(String(events[0]!.detail)).asHash).toBe(await asHash(buildHops(SHIFTED)));
  });

  it('with an enriched baseline, an unconfirmed probe path whose probe as_hash is in the set does not hide a new enriched as_hash', async () => {
    // Route A (NORMAL) is confirmed by enrichment: probe and enriched as_hash agree, so the
    // enriched baseline holds A's as_hash X. Route B has other addresses but the same probe
    // ASNs (probe as_hash X); enrichment puts one of its hops in another ASN, so B's enriched
    // as_hash is Y and its probe path is never confirmed.
    const ROUTE_B: HopSpec[] = [['203.0.113.1', 64501], ['203.0.113.34', 64502], [null, null], [null, null], [ADDR, OLD]];
    const origins = (a: string): Asn | null => ({ '203.0.113.1': 64501, '203.0.113.33': 64502, '203.0.113.34': 64530, [ADDR]: OLD })[a] ?? null;
    const w = await world({ origins });
    // B's probe path was already stored during learning (no sample of it reached a baseline).
    const bHops = buildHops(ROUTE_B);
    const bProbe = await w.repos.paths.insertIfAbsent({ ipHash: await ipHash(bHops), asHash: await asHash(bHops), hops: bHops, hopCount: bHops.length, firstSeenAt: hour(1), enrichedAt: null });
    await learned(w);
    const b = await baselineOf(w, w.sources[0]!);
    expect(b.pathBasis).toBe('enriched');
    expect(b.asHashes).toEqual([{ hash: await asHash(bHops), share: 1 }]);

    const m = await w.add(w.sources[0]!, hour(25), ROUTE_B);
    expect((m as { pathId: number }).pathId).toBe(bProbe.id);
    await w.deliver(m);
    expect((await w.repos.paths.get(bProbe.id))!.enrichedAt).toBeNull();
    expect(w.events().map((e) => e.type)).toEqual(['AS_PATH_SHIFT']);
  });

  it('when no sample of the lookback is enriched (every lookup failing), the baseline falls back to probe paths and AS_PATH_SHIFT keeps working', async () => {
    let failing = true;
    const lookup: OriginLookup = {
      originAt: async (a) => {
        if (failing) throw new LookupFailedError('rate limited');
        return table(a);
      },
    };
    const w = await world({ lookup });
    await learned(w);
    const b = await baselineOf(w, w.sources[0]!);
    expect(b.pathBasis).toBe('probe');
    expect(b.asHashes).toEqual([{ hash: await probeHash(), share: 1 }]);
    const warned = w.logs.entries.filter((e) => e.level === 'warn' && e.message.includes('too few samples in the lookback are on enriched paths'));
    // Bounded per tick: three pairs here, at most five lines.
    expect(warned.length).toBeGreaterThan(0);
    expect(warned.length).toBeLessThanOrEqual(5);

    // Lookups recover: normal routes are re-pointed to enriched paths and raise nothing; a new
    // route is raised.
    failing = false;
    for (const s of w.sources) await w.deliver(await w.add(s, hour(25), NORMAL));
    expect(w.events()).toEqual([]);
    await w.deliver(await w.add(w.sources[0]!, hour(26), SHIFTED));
    expect(w.events().map((e) => e.type)).toEqual(['AS_PATH_SHIFT']);
  });
  it('while lookups keep failing (probe-basis baseline), AS_PATH_SHIFT still judges the unchanged probe path', async () => {
    // Outage, wrong token scope or an open breaker from the start: every sample is skipped, so
    // the baseline stays on probe paths. Dropping the path-shape rules for skipped samples would
    // mask AS_PATH_SHIFT for as long as that lasts.
    const lookup: OriginLookup = {
      originAt: async () => {
        throw new LookupFailedError('breaker open');
      },
    };
    const w = await world({ lookup });
    await learned(w);
    expect((await baselineOf(w, w.sources[0]!)).pathBasis).toBe('probe');
    for (const s of w.sources) await w.deliver(await w.add(s, hour(25), NORMAL));
    expect(w.events()).toEqual([]);
    const m = await w.add(w.sources[0]!, hour(25.5), SHIFTED);
    await w.deliver(m);
    const events = w.events();
    expect(events.map((e) => e.type)).toEqual(['AS_PATH_SHIFT']);
    expect(JSON.parse(String(events[0]!.detail)).asHash).toBe(await asHash(buildHops(SHIFTED)));
    // The sample kept its probe path.
    expect((await w.repos.samples.get((m as { sampleId: number }).sampleId))!.pathId).toBe((m as { pathId: number }).pathId);
    await w.deliver(await w.add(w.sources[1]!, hour(26), NORMAL));
    expect(w.events().map((e) => e.type)).toEqual(['AS_PATH_SHIFT']);
  });

  describe('redelivery after a re-point (the handler failed after samples.setPath)', () => {
    /** A context whose baseline read fails, so the handler throws after enrichment re-pointed the sample. */
    const failingAfterRepoint = (c: ModuleContext): ModuleContext => {
      const baselines = new Proxy(c.repos.baselines, {
        get: (t, k) => {
          if (k === 'get') return async () => Promise.reject(new Error('D1 unavailable'));
          const v = Reflect.get(t, k) as unknown;
          return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
        },
      });
      const repos = new Proxy(c.repos, {
        get: (t, k) => (k === 'baselines' ? baselines : (Reflect.get(t, k) as unknown)),
      });
      return { ...c, repos };
    };

    async function probeBasisWorld() {
      const sw = { on: false };
      const w = await world({ origins: table, switch: sw });
      await learned(w);
      expect((await baselineOf(w, w.sources[0]!)).pathBasis).toBe('probe');
      sw.on = true;
      return w;
    }

    it('judges the probe path the message names, so a normal route raises no false AS_PATH_SHIFT', async () => {
      const w = await probeBasisWorld();
      const m = await w.add(w.sources[0]!, hour(25), NORMAL);
      await expect(w.deliver(m, failingAfterRepoint(w.ctx()))).rejects.toThrow('D1 unavailable');
      // The first attempt re-pointed the sample at its enriched path.
      const s = (await w.repos.samples.get((m as { sampleId: number }).sampleId))!;
      expect(s.pathId).not.toBe((m as { pathId: number }).pathId);
      expect((await w.repos.paths.get(s.pathId!))!.asHash).toBe(await enrichedHash());
      await w.deliver(m);
      expect(w.events()).toEqual([]);
      expect(w.logs.entries.some((e) => e.message.includes('AS_PATH_SHIFT judged on the probe path'))).toBe(true);
    });

    it('still raises a real new route on redelivery, once', async () => {
      const w = await probeBasisWorld();
      const m = await w.add(w.sources[0]!, hour(25), SHIFTED);
      await expect(w.deliver(m, failingAfterRepoint(w.ctx()))).rejects.toThrow('D1 unavailable');
      await w.deliver(m);
      await w.deliver(m);
      const events = w.events();
      expect(events.map((e) => e.type)).toEqual(['AS_PATH_SHIFT']);
      expect(JSON.parse(String(events[0]!.detail)).asHash).toBe(await asHash(buildHops(SHIFTED)));
    });

    it('does not look up origins again for an already re-pointed sample', async () => {
      let calls = 0;
      const w = await world({ origins: (a) => (calls++, table(a)) });
      await learned(w);
      const m = await w.add(w.sources[0]!, hour(25), SHIFTED);
      await expect(w.deliver(m, failingAfterRepoint(w.ctx()))).rejects.toThrow('D1 unavailable');
      const before = calls;
      await w.deliver(m);
      expect(calls).toBe(before);
      expect(w.events().map((e) => e.type)).toEqual(['AS_PATH_SHIFT']);
    });
  });
});

describe('asPathShiftPath', () => {
  const probe = pathRow([['203.0.113.1', 64501]]);
  const confirmed = pathRow([['203.0.113.1', 64501]], { enrichedAt: SEED_AT });
  const enriched = pathRow([['203.0.113.1', 64520]], { enrichedAt: SEED_AT });

  it('judges on the unconfirmed probe path only against a probe-basis baseline, frozen or not', () => {
    expect(asPathShiftPath(baselineRow({ pathBasis: 'probe' }), enriched, probe)).toBe(probe);
    expect(asPathShiftPath(baselineRow({ pathBasis: 'probe', frozen: true }), enriched, probe)).toBe(probe);
  });

  it('judges on the enriched path against an enriched baseline, after a confirmed probe path, without a re-point, or without a baseline', () => {
    expect(asPathShiftPath(baselineRow({ pathBasis: 'enriched' }), enriched, probe)).toBe(enriched);
    expect(asPathShiftPath(baselineRow({ pathBasis: 'probe' }), enriched, confirmed)).toBe(enriched);
    expect(asPathShiftPath(baselineRow({ pathBasis: 'probe' }), enriched, null)).toBe(enriched);
    expect(asPathShiftPath(null, enriched, probe)).toBe(enriched);
  });
});

describe('bgp.ingested', () => {
  it('ignores streamed updates (rules read polled states)', async () => {
    const w = await world();
    const ids = await w.repos.bgpUpdates.insertBatch([
      { messageKey: 'k1', observedAt: hour(1), collector: 'rrc00', peerAsn: 64508, peerAddress: null, prefix: '192.0.2.0/24', kind: 'announce', asPath: [64508, OLD, NEW], regionId: w.regionId },
    ]);
    const m = makeMessage('bgp.ingested', { id: 'u1', emittedAt: hour(1), campaignId: CAMPAIGN, kind: 'updates', prefix: '192.0.2.0/24', regionId: w.regionId, updateIds: ids });
    expect(await w.deliver(m)).toBe(0);
    expect(w.events()).toEqual([]);
  });

  it('raises ORIGIN_CHANGE and MOAS from consecutive states and anchors the incident on ORIGIN_CHANGE', async () => {
    const w = await world();
    const state = async (at: string, origins: { asn: number; peerShare: number }[]) => {
      const id = await w.repos.bgpStates.insert({
        prefix: '192.0.2.0/24',
        regionId: w.regionId,
        polledAt: at,
        origins,
        distinctPathCount: 10,
        peerCount: 40,
        collectorCount: 8,
        campaignAsnPresent: origins.some((o) => o.asn === NEW),
        campaignAsnsSeen: origins.some((o) => o.asn === NEW) ? [NEW] : [],
        rawKey: null,
      });
      return w.deliver(makeMessage('bgp.ingested', { id: `s${id}`, emittedAt: at, campaignId: CAMPAIGN, kind: 'state', prefix: '192.0.2.0/24', regionId: w.regionId, bgpStateId: id }));
    };
    await state(hour(1), [{ asn: OLD, peerShare: 1 }]);
    await state(hour(2), [{ asn: NEW, peerShare: 0.5 }, { asn: OLD, peerShare: 0.5 }]);
    expect(w.events().map((e) => e.type).sort()).toEqual(['MOAS', 'ORIGIN_CHANGE']);
    const inc = w.db.sqlite.prepare('SELECT anchor_event_id FROM incidents').get() as { anchor_event_id: string };
    expect(w.events().find((e) => e.id === inc.anchor_event_id)!.type).toBe('ORIGIN_CHANGE');
  });
});

const TARGET_PREFIX = '192.0.2.0/24';

async function watchTarget(w: World) {
  await w.repos.watchedPrefixes.upsert({ campaignId: CAMPAIGN, prefix: TARGET_PREFIX, parentRange: TARGET_PREFIX, regionId: w.regionId, origin: 'published', firstSeenAt: SEED_AT, lastSeenAt: SEED_AT, active: true });
}

async function insertState(w: World, at: string, origins: { asn: number; peerShare: number }[]) {
  return w.repos.bgpStates.insert({
    prefix: TARGET_PREFIX, regionId: w.regionId, polledAt: at, origins, distinctPathCount: 10, peerCount: 40, collectorCount: 8, campaignAsnPresent: false, campaignAsnsSeen: [], rawKey: null,
  });
}

describe('enrichment lookup failures', () => {
  // The routing table puts the transit hops in other ASNs than the probe reports, so baselines
  // hold lookup ASNs. Mixing in one probe ASN would look like a new AS path.
  const table = (a: string): Asn | null => ({ '203.0.113.1': 64520, '203.0.113.33': 64510, [ADDR]: OLD })[a] ?? null;

  it('a failure for one hop skips enrichment and AS_PATH_SHIFT for that sample, but loss is still raised', async () => {
    let failing = false;
    const lookup: OriginLookup = {
      originAt: async (a) => {
        if (failing && a === '203.0.113.1') throw new LookupFailedError('rate limited', hour(25.2));
        return table(a);
      },
    };
    const w = await world({ lookup });
    await learned(w);
    failing = true;
    const m = await w.add(w.sources[0]!, hour(25), NORMAL, { lossPct: 50 });
    await w.deliver(m);
    expect(w.events().map((e) => e.type)).toEqual(['LOSS']);
    // The sample keeps its probe path, which stays unenriched.
    const s = (await w.repos.samples.get((m as { sampleId: number }).sampleId))!;
    expect(s.pathId).toBe((m as { pathId: number }).pathId);
    expect((await w.repos.paths.get(s.pathId!))!.enrichedAt).toBeNull();
    expect(w.logs.entries.some((e) => e.level === 'warn' && e.message.includes('enrichment skipped'))).toBe(true);
    // Once the lookup answers again, the same path is enriched and matches the baseline.
    failing = false;
    await w.deliver(await w.add(w.sources[0]!, hour(26), NORMAL));
    expect(w.events().map((e) => e.type)).toEqual(['LOSS']);
  });

  it('a spent window budget skips enrichment instead of raising a shift', async () => {
    // Behaves like the provider: one unit per network lookup, failure at 0.
    const lookup: OriginLookup = {
      originAt: async (a, _t, o) => {
        if (o?.budget) {
          if (o.budget.remaining <= 0) throw new LookupFailedError('lookup budget spent');
          o.budget.remaining -= 1;
        }
        return table(a);
      },
    };
    const w = await world({ lookup });
    await learned(w);
    // Hour 25 is a fresh 5-minute window; SHIFTED has three answered hops.
    await w.repos.settings.set('enrich.lookup.origins_per_5min', 2, 'test', SEED_AT);
    await w.deliver(await w.add(w.sources[0]!, hour(25), SHIFTED));
    expect(w.events()).toEqual([]);
  });
});

describe('D1 query budget', () => {
  it('worst-case sample.ingested (enrichment re-point, three events, new incident) stays within 50 x cost < 1,000', async () => {
    // Through runtimeEnricher with a fake routing-table lookup: the target prefix is watched,
    // so the batch also reads the watch list and the prefix's latest state.
    // The routing table still says OLD; the campaign's own state (polled at 24:45) says NEW.
    const w = await world({ origins: (a) => (a === ADDR ? OLD : null) });
    await watchTarget(w);
    await learned(w);
    await insertState(w, hour(24.75), [{ asn: NEW, peerShare: 1 }]);
    // A new AS path (after enrichment), lossy and slow: AS_PATH_SHIFT + LOSS + LATENCY.
    const m = await w.add(w.sources[0]!, hour(25), SHIFTED, { lossPct: 50, rttMs: 100 });
    const cost = await w.deliver(m);
    expect(w.events().map((e) => e.type).sort()).toEqual(['AS_PATH_SHIFT', 'LATENCY', 'LOSS']);
    const s = (await w.repos.samples.get((m as { sampleId: number }).sampleId))!;
    expect((await w.repos.paths.get(s.pathId!))!.hops.at(-1)!.asn).toBe(NEW);
    // Includes the per-batch settings read and the uncached target read.
    console.log('detector worst-case sample.ingested D1 queries', cost);
    expect(cost).toBeLessThanOrEqual(18);
    expect(cost * 50).toBeLessThan(1000);
  });

  it('a quiet baseline-mode sample costs a handful of reads, and a batch shares target and settings reads', async () => {
    const w = await world();
    await learned(w);
    const ctx = w.ctx();
    const costs: number[] = [];
    for (const s of w.sources) costs.push(await w.deliver(await w.add(s, hour(25), NORMAL), ctx));
    console.log('detector quiet sample.ingested D1 queries', costs);
    expect(costs[0]).toBeLessThanOrEqual(6);
    expect(Math.max(...costs.slice(1))).toBeLessThanOrEqual(4);
  });

  it('spreads daily recomputes: each pair has one minute slot per day', () => {
    const pairs = Array.from({ length: 440 }, (_, i) => [`src-${i % 22}`, `target-${Math.floor(i / 22)}`] as const);
    const perSlot = new Map<number, number>();
    for (const [s, t] of pairs) perSlot.set(slotOf(s, t, 1440), (perSlot.get(slotOf(s, t, 1440)) ?? 0) + 1);
    expect([...perSlot.values()].reduce((a, b) => a + b, 0)).toBe(440);
    expect(Math.max(...perSlot.values())).toBeLessThanOrEqual(5);
  });
});
