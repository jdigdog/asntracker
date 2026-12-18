import { readFileSync } from 'node:fs';
import {
  parseMessage,
  planSeed,
  type CollectRequested,
  type MessageBus,
  type ModuleContext,
  type ProbeInfo,
  type ProbeResult,
  type QueueMessage,
} from '@routemon/contracts';
import { PROBE_FIXTURES, loadFixture } from '@routemon/contracts/fixtures';
import { NO_PROVIDERS, captureLogger, createTestContext, createTestDb, fixedClock, FakeRawStore, type TestDatabase } from '@routemon/contracts/testing';
import { createRepositories, createSettingsReader, loadSeed } from '@routemon/storage';
import { beforeEach, describe, expect, it } from 'vitest';
import { module } from './index';
import { BUDGET_WARNING_KEY } from './scheduler';
import { FakeProbeProvider, okResult, rateLimited } from './testing';

const SEED = JSON.parse(readFileSync(new URL('../../../../../seed/campaign-1.json', import.meta.url), 'utf8')) as unknown;
const plan = planSeed(SEED, '2026-12-18T00:00:00Z');
const AMAZON = plan.campaign.excludedSourceAsns;
const PRIMARIES = plan.sources.filter((s) => s.fallbackFor === null).length;
const TARGETS = plan.targets.length;

/** Every metro has one eligible probe plus probes that must never be selected. */
function probeList(): ProbeInfo[] {
  const metros = [...new Set(plan.sources.map((s) => s.metro))];
  return metros.flatMap((metro, i) => [
    ...AMAZON.map((asn) => ({ id: null, city: metro, country: 'ZZ', asn, network: 'excluded', tags: ['datacenter-network'] })),
    { id: null, city: metro, country: 'ZZ', asn: 64600 + i, network: 'cloud', tags: ['datacenter-network', `aws-zz-${i}`] },
    { id: null, city: metro, country: 'ZZ', asn: 64800 + i, network: `eyeball-${i}`, tags: ['eyeball-network'] },
  ]);
}

/** A bus that records send options too. */
class RecordingBus implements MessageBus {
  readonly sent: QueueMessage[] = [];
  readonly delayed: { message: QueueMessage; delaySeconds: number | undefined }[] = [];
  private delivered = 0;
  async send(message: QueueMessage, options?: { delaySeconds?: number }) {
    this.sent.push(message);
    this.delayed.push({ message, delaySeconds: options?.delaySeconds });
  }
  async sendBatch(messages: QueueMessage[]) {
    this.sent.push(...messages);
  }
  ofType<T extends QueueMessage['type']>(type: T) {
    return this.sent.filter((m): m is Extract<QueueMessage, { type: T }> => m.type === type);
  }
  /** Messages sent since the last call. */
  drain(): QueueMessage[] {
    const out = this.sent.slice(this.delivered);
    this.delivered = this.sent.length;
    return out;
  }
}

interface Harness {
  db: TestDatabase;
  ctx: ModuleContext;
  bus: RecordingBus;
  raw: FakeRawStore;
  provider: FakeProbeProvider;
  clock: ReturnType<typeof fixedClock>;
  log: ReturnType<typeof captureLogger>;
  tick(at?: string): Promise<void>;
  deliver(filter?: (m: CollectRequested) => boolean): Promise<CollectRequested[]>;
  count(sql: string, ...params: (string | number)[]): number;
}

async function harness(start = '2026-12-24T05:00:00Z', provider = new FakeProbeProvider(probeList())): Promise<Harness> {
  const db = createTestDb();
  const repos = createRepositories(db);
  await loadSeed(repos, SEED, { now: '2026-12-18T00:00:00Z' });
  const bus = new RecordingBus();
  const raw = new FakeRawStore();
  const clock = fixedClock(start);
  const log = captureLogger();
  const ctx = createTestContext({
    repos,
    settings: createSettingsReader(repos.settings),
    providers: { ...NO_PROVIDERS, probe: provider },
    bus,
    raw,
    clock,
    log,
  });
  const handle = module.handlers!['collect.requested']!;
  const h: Harness = {
    db,
    ctx,
    bus,
    raw,
    provider,
    clock,
    log,
    async tick(at) {
      if (at) clock.set(at);
      // A fresh settings reader per invocation, as the worker builds one per tick.
      ctx.settings = createSettingsReader(repos.settings);
      await module.onCron!(ctx, clock.now());
    },
    async deliver(filter = () => true) {
      const batch = bus.drain().filter((m): m is CollectRequested => m.type === 'collect.requested').filter(filter);
      for (const m of batch) {
        const parsed = parseMessage(JSON.parse(JSON.stringify(m)));
        expect(parsed.ok, JSON.stringify(parsed)).toBe(true);
        await handle(m, ctx);
      }
      return batch;
    },
    count(sql, ...params) {
      return Number((db.sqlite.prepare(sql).get(...params) as { n: number }).n);
    },
  };
  return h;
}

const fixtureResults = (name: string) => (loadFixture(`${PROBE_FIXTURES}/${name}`).expected as { results: ProbeResult[] }).results;

describe('two-tick collection', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await harness();
  });

  it('tick N creates measurements without waiting; a later tick fetches and stores samples', async () => {
    await h.tick();
    const creates = await h.deliver();
    expect(creates).toHaveLength(TARGETS);
    expect(creates.every((m) => m.stage === 'create' && m.mode === 'baseline' && m.reason === 'scheduled')).toBe(true);
    expect(h.provider.created).toHaveLength(TARGETS);
    expect(h.provider.fetched).toHaveLength(0);
    expect(h.count(`SELECT COUNT(*) n FROM measurements WHERE status = 'pending'`)).toBe(TARGETS);
    expect(h.count('SELECT COUNT(*) n FROM samples')).toBe(0);

    // Every measurement: all slots, TCP MTR to the target port, never an excluded network.
    for (const c of h.provider.created) {
      expect(c.request.probes).toHaveLength(PRIMARIES);
      expect(c.request.spec).toEqual(plan.campaign.defaultProbe);
      for (const p of c.request.probes) expect(AMAZON).not.toContain(p.asn);
    }

    await h.tick('2026-12-24T05:01:00Z');
    const fetches = await h.deliver();
    expect(fetches).toHaveLength(TARGETS);
    expect(fetches.every((m) => m.stage === 'fetch' && m.measurementId)).toBe(true);
    expect(h.count(`SELECT COUNT(*) n FROM measurements WHERE status = 'fetched'`)).toBe(TARGETS);
    expect(h.count('SELECT COUNT(*) n FROM samples')).toBe(TARGETS * PRIMARIES);
    expect(h.count(`SELECT COUNT(*) n FROM samples WHERE status = 'ok' AND reached = 1 AND resolved_address IS NOT NULL`)).toBe(TARGETS * PRIMARIES);
    // Every sample has the same synthetic hops: one path row.
    expect(h.count('SELECT COUNT(*) n FROM paths')).toBe(1);
    expect(h.count('SELECT COUNT(DISTINCT path_id) n FROM samples')).toBe(1);

    const ingested = h.bus.ofType('sample.ingested');
    expect(ingested).toHaveLength(TARGETS * PRIMARIES);
    expect(new Set(ingested.map((m) => m.sampleId)).size).toBe(TARGETS * PRIMARIES);

    // Raw JSON keyed by date and measurement id: one create record and one result per measurement.
    const keys = [...h.raw.objects.keys()];
    expect(keys).toHaveLength(2 * TARGETS);
    expect(keys.every((k) => k.startsWith('probe/fake/2026/12/24/'))).toBe(true);
    expect(h.count('SELECT COUNT(*) n FROM samples WHERE raw_key IS NULL')).toBe(0);

    // The probe that actually ran is recorded on its slot.
    const slots = await h.ctx.repos.sources.list(plan.campaign.id);
    expect(slots.filter((s) => s.lastProbe !== null)).toHaveLength(PRIMARIES);
    for (const s of slots.filter((x) => x.lastProbe)) expect(AMAZON).not.toContain(s.lastProbe!.asn);
  });

  it('nothing is created or fetched on ticks with nothing due', async () => {
    await h.tick('2026-12-24T05:17:00Z');
    expect(await h.deliver()).toEqual([]);
    expect(h.provider.limitsCalls).toBe(0);
  });

  it('matches results to slots by probe when the provider reorders them', async () => {
    h.provider.reverseResults = true;
    await h.tick();
    await h.deliver();
    await h.tick('2026-12-24T05:01:00Z');
    await h.deliver();
    const rows = h.db.sqlite.prepare('SELECT s.source_id, s.probe_city, src.metro FROM samples s JOIN sources src ON src.id = s.source_id').all() as {
      probe_city: string;
      metro: string;
    }[];
    expect(rows).toHaveLength(TARGETS * PRIMARIES);
    for (const r of rows) expect(r.probe_city).toBe(r.metro);
  });
});

describe('re-delivery', () => {
  it('a create message delivered twice makes one measurement', async () => {
    const h = await harness();
    await h.tick();
    const batch = h.bus.drain() as CollectRequested[];
    const handle = module.handlers!['collect.requested']!;
    for (const m of [...batch, ...batch]) await handle(m, h.ctx);
    expect(h.provider.created).toHaveLength(TARGETS);
    expect(h.count('SELECT COUNT(*) n FROM measurements')).toBe(TARGETS);
  });

  it('a fetch message delivered twice stores each sample once', async () => {
    const h = await harness();
    await h.tick();
    await h.deliver();
    await h.tick('2026-12-24T05:01:00Z');
    const batch = h.bus.drain() as CollectRequested[];
    const handle = module.handlers!['collect.requested']!;
    for (const m of [...batch, ...batch]) await handle(m, h.ctx);
    expect(h.count('SELECT COUNT(*) n FROM samples')).toBe(TARGETS * PRIMARIES);
    expect(h.provider.fetched).toHaveLength(TARGETS);
    expect(h.bus.ofType('sample.ingested')).toHaveLength(TARGETS * PRIMARIES);
  });

  it('a fetch retried after a crash part-way re-sends the same message ids and no new rows', async () => {
    const h = await harness();
    await h.tick();
    await h.deliver();
    await h.tick('2026-12-24T05:01:00Z');
    const [first] = h.bus.drain() as CollectRequested[];
    const handle = module.handlers!['collect.requested']!;
    const markFetched = h.ctx.repos.measurements.markFetched.bind(h.ctx.repos.measurements);
    h.ctx.repos.measurements.markFetched = async () => {
      throw new Error('crash before marking fetched');
    };
    await expect(handle(first!, h.ctx)).rejects.toThrow(/crash/);
    const afterCrash = h.bus.ofType('sample.ingested').map((m) => m.id);
    h.ctx.repos.measurements.markFetched = markFetched;
    await handle(first!, h.ctx);
    const all = h.bus.ofType('sample.ingested').map((m) => m.id);
    expect(h.count('SELECT COUNT(*) n FROM samples')).toBe(PRIMARIES);
    expect(new Set(all)).toEqual(new Set(afterCrash));
  });

  it('the same cron tick run twice enqueues messages with the same ids', async () => {
    const h = await harness();
    await h.tick();
    await h.tick();
    const ids = h.bus.drain().map((m) => m.id);
    expect(ids).toHaveLength(2 * TARGETS);
    expect(new Set(ids).size).toBe(TARGETS);
  });
});

describe('failure handling', () => {
  it('probe offline and unresolved target are stored explicitly, never as loss; a missing result is failed', async () => {
    const h = await harness();
    await h.tick();
    await h.deliver();
    const first = h.provider.created[0]!;
    const [offline] = fixtureResults('mtr-probe-offline.json');
    const [unresolved] = fixtureResults('mtr-unresolved-target.json');
    const [lossy] = fixtureResults('mtr-tcp-lossy.json');
    h.provider.results.set(first.ref, (request) => {
      const [a, b, c, ...rest] = request.probes;
      const id = (p: typeof a) => ({ asn: p!.asn ?? null, city: p!.city, country: p!.country ?? null, network: null });
      return {
        status: 'finished',
        raw: {},
        // The last selector gets no result at all.
        results: [
          { ...offline!, probe: id(a) },
          { ...unresolved!, probe: id(b) },
          { ...lossy!, probe: id(c) },
          ...rest.slice(0, -1).map((p) => okResult(id(p))),
        ],
      };
    });
    await h.tick('2026-12-24T05:01:00Z');
    await h.deliver();
    const { target_id: targetId } = h.db.sqlite.prepare('SELECT target_id FROM measurements WHERE provider_ref = ?').get(first.ref) as { target_id: string };
    const rows = h.db.sqlite.prepare('SELECT status, loss_pct, reached, rtt_avg_ms FROM samples WHERE target_id = ? ORDER BY id').all(targetId) as {
      status: string;
      loss_pct: number | null;
      reached: number | null;
      rtt_avg_ms: number | null;
    }[];
    const by = (s: string) => rows.filter((r) => r.status === s);
    expect(by('probe_offline')).toEqual([{ status: 'probe_offline', loss_pct: null, reached: null, rtt_avg_ms: null }]);
    expect(by('unresolved_target')).toEqual([{ status: 'unresolved_target', loss_pct: null, reached: null, rtt_avg_ms: null }]);
    expect(by('failed')).toEqual([{ status: 'failed', loss_pct: null, reached: null, rtt_avg_ms: null }]);
    expect(rows.find((r) => r.loss_pct === 33.3)).toBeTruthy();
    expect(rows).toHaveLength(PRIMARIES);
  });

  it('a result still in progress stays pending and is fetched again; out of attempts it fails without loss', async () => {
    const h = await harness();
    await h.tick();
    await h.deliver();
    for (const c of h.provider.created) h.provider.results.set(c.ref, { status: 'pending' });
    const max = (await h.ctx.settings.all())['collect.max_fetch_attempts'];
    const delay = (await h.ctx.settings.all())['collect.fetch_delay_seconds'];
    let t = Date.parse('2026-12-24T05:00:00Z');
    for (let i = 0; i < max; i++) {
      t += delay * 1000;
      await h.tick(new Date(t).toISOString());
      await h.deliver((m) => m.stage === 'fetch');
      expect(h.count('SELECT COUNT(*) n FROM samples')).toBe(0);
    }
    expect(h.provider.fetched).toHaveLength(TARGETS * max);
    t += delay * 1000;
    await h.tick(new Date(t).toISOString());
    expect(h.count(`SELECT COUNT(*) n FROM measurements WHERE status = 'failed'`)).toBe(TARGETS);
    expect(h.count(`SELECT COUNT(*) n FROM samples WHERE status = 'failed' AND loss_pct IS NULL AND reached IS NULL`)).toBe(TARGETS * PRIMARIES);
  });

  it('a measurement the provider reports failed is stored as failed samples', async () => {
    const h = await harness();
    await h.tick();
    await h.deliver();
    for (const c of h.provider.created) h.provider.results.set(c.ref, { status: 'failed', raw: { error: 'gone' }, error: 'gone' });
    await h.tick('2026-12-24T05:01:00Z');
    await h.deliver();
    expect(h.count(`SELECT COUNT(*) n FROM measurements WHERE status = 'failed'`)).toBe(TARGETS);
    expect(h.count(`SELECT COUNT(*) n FROM samples WHERE status = 'failed' AND loss_pct IS NULL`)).toBe(TARGETS * PRIMARIES);
  });

  it('rate limited on create: deferred with backoff until the provider allows it', async () => {
    const h = await harness();
    h.provider.createErrors = [rateLimited('2026-12-24T05:02:00Z')];
    await h.tick();
    await h.deliver();
    // The first target hit the limit; it and every target after it in its message are deferred.
    const deferred = h.bus.delayed.filter((d) => d.delaySeconds !== undefined);
    expect(deferred).toHaveLength(1);
    expect(deferred[0]!.delaySeconds).toBe(121);
    expect(h.provider.created).toHaveLength(TARGETS - 1);
    // Delivered later, the deferred message creates the missing measurement once.
    await h.deliver();
    expect(h.provider.created).toHaveLength(TARGETS);
    expect(h.count('SELECT COUNT(*) n FROM measurements')).toBe(TARGETS);
  });

  it('rate limited past the next round of the same mode: the round is skipped', async () => {
    const h = await harness('2027-01-09T17:02:00Z');
    h.provider.createErrors = Array.from({ length: 10 }, () => rateLimited('2027-01-09T17:30:00Z'));
    await h.tick();
    const batch = await h.deliver();
    const window = batch.filter((m) => m.mode === 'window');
    expect(window.length).toBeGreaterThan(0);
    expect(h.bus.delayed.filter((d) => d.delaySeconds !== undefined)).toEqual([]);
    expect(h.log.entries.some((e) => e.message.includes('round skipped'))).toBe(true);
  });

  it('without a provider the collector schedules nothing', async () => {
    const h = await harness();
    h.ctx.providers = NO_PROVIDERS;
    await h.tick();
    expect(h.bus.sent).toEqual([]);
  });
});

describe('budget guard in the scheduler', () => {
  it('cap reached: window rounds fall back to baseline cadence and a warning is written to settings', async () => {
    const h = await harness('2027-01-09T17:02:00Z');
    await h.ctx.repos.settings.set('budget.globalping.hourly_cap', 440, 'test', '2027-01-09T00:00:00Z');
    await h.tick();
    expect(h.bus.drain()).toEqual([]);
    const warning = (await h.ctx.repos.settings.get(BUDGET_WARNING_KEY))!.value as { reasons: string[]; regions: { mode: string; grantedMinutes: number }[] };
    expect(warning.reasons).toContain('hourly_cap');
    expect(warning.regions.length).toBeGreaterThan(0);
    expect(warning.regions.every((r) => r.grantedMinutes === 60)).toBe(true);

    // At the top of the hour the region still gets its (baseline-cadence) round, as window mode.
    await h.tick('2027-01-09T18:00:00Z');
    const top = h.bus.drain() as CollectRequested[];
    expect(top).toHaveLength(TARGETS);
    expect(top.some((m) => m.mode === 'window')).toBe(true);

    // Cap restored: the warning is cleared.
    await h.ctx.repos.settings.set('budget.globalping.hourly_cap', 3000, 'test', '2027-01-09T18:00:00Z');
    await h.tick('2027-01-09T18:02:00Z');
    expect((await h.ctx.repos.settings.get(BUDGET_WARNING_KEY))!.value).toBeNull();
    expect((h.bus.drain() as CollectRequested[]).every((m) => m.mode === 'window')).toBe(true);
  });

  it('follows the provider limit even when the configured cap is higher', async () => {
    const provider = new FakeProbeProvider(probeList(), { remaining: 500, limitPerHour: 500, resetAt: null });
    const h = await harness('2027-01-09T17:02:00Z', provider);
    await h.tick();
    const warning = (await h.ctx.repos.settings.get(BUDGET_WARNING_KEY))!.value as { providerLimitPerHour: number; configuredCapPerHour: number };
    expect(warning.providerLimitPerHour).toBe(500);
    expect(warning.configuredCapPerHour).toBe(3000);
  });

  it('writes the warning once while nothing changes', async () => {
    const h = await harness('2027-01-09T17:02:00Z');
    await h.ctx.repos.settings.set('budget.globalping.hourly_cap', 440, 'test', '2027-01-09T00:00:00Z');
    await h.tick();
    const first = (await h.ctx.repos.settings.get(BUDGET_WARNING_KEY))!.updatedAt;
    await h.tick('2027-01-09T17:04:00Z');
    expect((await h.ctx.repos.settings.get(BUDGET_WARNING_KEY))!.updatedAt).toBe(first);
  });

  it('a limits error falls back to the configured cap', async () => {
    const provider = new FakeProbeProvider(probeList(), new Error('limits down'));
    const h = await harness('2027-01-09T17:02:00Z', provider);
    await h.tick();
    expect((h.bus.drain() as CollectRequested[]).filter((m) => m.mode === 'window').length).toBeGreaterThan(0);
  });
});

describe('simulated window day through cron and the queue', () => {
  it('produces the expected measurements per mode', async () => {
    const h = await harness('2027-01-09T00:00:00Z');
    const start = Date.parse('2027-01-09T00:00:00Z');
    for (let minute = 0; minute < 1440; minute++) {
      await h.tick(new Date(start + minute * 60_000).toISOString());
      await h.deliver((m) => m.stage === 'create');
    }
    const rows = h.db.sqlite.prepare('SELECT mode, COUNT(*) n FROM measurements GROUP BY mode ORDER BY mode').all() as { mode: string; n: number }[];
    expect(Object.fromEntries(rows.map((r) => [r.mode, Number(r.n)]))).toEqual({ baseline: 461, window: 363, settle: 12 });
    expect(h.provider.created).toHaveLength(836);
    // The provider list is cached, not fetched per measurement.
    expect(h.provider.listCalls).toBeLessThanOrEqual(1440 / 15 + 1);
  }, 60_000);
});
