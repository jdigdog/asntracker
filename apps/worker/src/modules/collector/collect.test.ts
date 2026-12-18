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
import { clearProbeCache, FETCH_SWEEP_LIMIT, MAX_FAILURES_PER_TICK, cachedProbes, sweepDueFetches } from './collect';
import { module } from './index';
import { BUDGET_WARNING_KEY } from './scheduler';
import { FakeProbeProvider, httpError, okResult, rateLimited, timeoutError } from './testing';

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
  clearProbeCache();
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
    // Given up at most MAX_FAILURES_PER_TICK per tick; the rest on the following ticks.
    t += delay * 1000;
    await h.tick(new Date(t).toISOString());
    expect(h.count(`SELECT COUNT(*) n FROM measurements WHERE status = 'failed'`)).toBe(MAX_FAILURES_PER_TICK);
    for (let i = 0; i < Math.ceil(TARGETS / MAX_FAILURES_PER_TICK); i++) {
      t += 60_000;
      await h.tick(new Date(t).toISOString());
    }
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

  it('unknown limits grant no window or settle speed-up; baseline rounds still go out', async () => {
    const provider = new FakeProbeProvider(probeList(), new Error('limits down'));
    const h = await harness('2027-01-09T17:02:00Z', provider);
    await h.tick();
    expect(h.bus.drain()).toEqual([]);
    const warning = (await h.ctx.repos.settings.get(BUDGET_WARNING_KEY))!.value as { reasons: string[]; regions: { grantedMinutes: number }[] };
    expect(warning.reasons).toContain('limits_unknown');
    expect(warning.regions.every((r) => r.grantedMinutes === 60)).toBe(true);
    await h.tick('2027-01-09T18:00:00Z');
    expect(h.bus.drain()).toHaveLength(TARGETS);
  });

  it('a slow failing limits call still lets the fetch sweep run in the same tick', async () => {
    const provider = new FakeProbeProvider(probeList());
    const h = await harness('2026-12-24T05:00:00Z', provider);
    await h.tick();
    await h.deliver();
    provider.limits = timeoutError();
    provider.limitsDelayMs = 20;
    // 06:00: a baseline round is due (limits are read) and the 05:00 measurements are due for fetch.
    await h.tick('2026-12-24T06:00:00Z');
    const sent = h.bus.drain() as CollectRequested[];
    expect(sent.filter((m) => m.stage === 'fetch')).toHaveLength(TARGETS);
    expect(sent.filter((m) => m.stage === 'create')).toHaveLength(TARGETS);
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

/** max_retries of the collect-requested consumer in wrangler.toml. */
const QUEUE_MAX_RETRIES = 5;

/**
 * Delivers one message with queue semantics: a handler that resolves acks it; one that throws
 * gets it redelivered, up to max_retries times, after which it is dead-lettered. Nothing is
 * redelivered unless the handler throws.
 */
async function viaQueue(message: CollectRequested, ctx: ModuleContext): Promise<{ deliveries: number; acked: boolean }> {
  const handle = module.handlers!['collect.requested']!;
  let deliveries = 0;
  while (deliveries <= QUEUE_MAX_RETRIES) {
    deliveries += 1;
    try {
      await handle(JSON.parse(JSON.stringify(message)) as CollectRequested, ctx);
      return { deliveries, acked: true };
    } catch {
      // retried
    }
  }
  return { deliveries, acked: false };
}

describe('no second POST once the provider may have accepted a measurement', () => {
  /** One create message for one target, delivered by hand. */
  async function oneCreate(h: Harness): Promise<CollectRequested> {
    await h.tick();
    const [first] = h.bus.drain() as CollectRequested[];
    return first!;
  }
  const handle = module.handlers!['collect.requested']!;

  it('measurements.create failing once: the handler throws, and the queue redelivery restores the row from the create record', async () => {
    const h = await harness();
    const msg = await oneCreate(h);
    const create = h.ctx.repos.measurements.create.bind(h.ctx.repos.measurements);
    let failures = 1;
    h.ctx.repos.measurements.create = async (m) => {
      if (failures-- > 0) throw new Error('D1 unavailable');
      return create(m);
    };
    const run = await viaQueue(msg, h.ctx);
    expect(run.deliveries).toBe(2);
    expect(run.acked).toBe(true);
    expect(h.log.entries.some((e) => e.level === 'error' && e.fields?.providerRef === 'fake-1')).toBe(true);
    expect(h.log.entries.some((e) => e.message.includes('restored from its create record'))).toBe(true);
    expect(h.provider.createCalls).toBe(1);
    expect(h.count(`SELECT COUNT(*) n FROM measurements WHERE provider_ref = 'fake-1'`)).toBe(1);
    expect(h.count('SELECT COUNT(*) n FROM measurements')).toBe(msg.targetIds.length);
  });

  it('measurements.create failing on every delivery: retried until dead-lettered, never POSTed again', async () => {
    const h = await harness();
    const msg = await oneCreate(h);
    h.ctx.repos.measurements.create = async () => {
      throw new Error('D1 unavailable');
    };
    const run = await viaQueue(msg, h.ctx);
    expect(run.acked).toBe(false);
    expect(run.deliveries).toBe(QUEUE_MAX_RETRIES + 1);
    expect(h.provider.createCalls).toBe(1);
  });

  it('raw.put of the create record failing once after acceptance: no second POST', async () => {
    const h = await harness();
    const msg = await oneCreate(h);
    const put = h.raw.put.bind(h.raw);
    let failures = 1;
    h.raw.put = async (key, body, meta) => {
      if (body.includes('"accepted"') && failures-- > 0) throw new Error('R2 unavailable');
      return put(key, body, meta);
    };
    await handle(msg, h.ctx);
    await handle(msg, h.ctx);
    expect(h.provider.createCalls).toBe(1);
    expect(h.count('SELECT COUNT(*) n FROM measurements')).toBe(1);
  });

  it('both writes failing after acceptance: the message is acked (nothing to restore from) and the round is skipped', async () => {
    const h = await harness();
    const msg = await oneCreate(h);
    const put = h.raw.put.bind(h.raw);
    h.raw.put = async (key, body, meta) => {
      if (body.includes('"accepted"')) throw new Error('R2 unavailable');
      return put(key, body, meta);
    };
    h.ctx.repos.measurements.create = async () => {
      throw new Error('D1 unavailable');
    };
    const run = await viaQueue(msg, h.ctx);
    expect(run).toEqual({ deliveries: 1, acked: true });
    expect(h.provider.createCalls).toBe(1);
    expect(h.log.entries.some((e) => e.level === 'error' && e.message.includes('both lost'))).toBe(true);
  });

  it('both writes failing after acceptance: a redelivery skips the round instead of POSTing', async () => {
    const h = await harness();
    const msg = await oneCreate(h);
    const put = h.raw.put.bind(h.raw);
    h.raw.put = async (key, body, meta) => {
      if (body.includes('"accepted"')) throw new Error('R2 unavailable');
      return put(key, body, meta);
    };
    const create = h.ctx.repos.measurements.create.bind(h.ctx.repos.measurements);
    let failures = 1;
    h.ctx.repos.measurements.create = async (m) => {
      if (failures-- > 0) throw new Error('D1 unavailable');
      return create(m);
    };
    await handle(msg, h.ctx);
    await handle(msg, h.ctx);
    expect(h.provider.createCalls).toBe(1);
    expect(h.log.entries.some((e) => e.message.includes('unknown outcome'))).toBe(true);
  });

  it('the marker write failing before the POST: the retry POSTs once', async () => {
    const h = await harness();
    const msg = await oneCreate(h);
    const put = h.raw.put.bind(h.raw);
    let failures = 1;
    h.raw.put = async (key, body, meta) => {
      if (failures-- > 0) throw new Error('R2 unavailable');
      return put(key, body, meta);
    };
    await expect(handle(msg, h.ctx)).rejects.toThrow(/R2/);
    expect(h.provider.createCalls).toBe(0);
    await handle(msg, h.ctx);
    expect(h.provider.createCalls).toBe(1);
    expect(h.count('SELECT COUNT(*) n FROM measurements')).toBe(1);
  });

  for (const [label, err] of [
    ['a 202 without an id', () => httpError(202)],
    ['a timeout', timeoutError],
  ] as const) {
    it(`${label} on create: no retry and no second POST on redelivery`, async () => {
      const h = await harness();
      const msg = await oneCreate(h);
      h.provider.createErrors = [err()];
      await handle(msg, h.ctx);
      await handle(msg, h.ctx);
      expect(h.provider.createCalls).toBe(1);
      expect(h.count('SELECT COUNT(*) n FROM measurements')).toBe(0);
    });
  }
});

describe('deterministic and transient create errors', () => {
  const handle = module.handlers!['collect.requested']!;

  for (const status of [400, 422]) {
    it(`HTTP ${status} fails the round once with a logged reason, without throwing`, async () => {
      const h = await harness();
      await h.tick();
      const [msg] = h.bus.drain() as CollectRequested[];
      h.provider.createErrors = [httpError(status)];
      await expect(handle(msg!, h.ctx)).resolves.toBeUndefined();
      expect(h.provider.createCalls).toBe(1);
      expect(h.log.entries.some((e) => e.level === 'error' && e.message.includes('rejected'))).toBe(true);
      expect(h.count('SELECT COUNT(*) n FROM measurements')).toBe(0);
    });
  }

  for (const status of [500, 503]) {
    it(`HTTP ${status} releases the record and throws so the queue retries, and the retry POSTs`, async () => {
      const h = await harness();
      await h.tick();
      const [msg] = h.bus.drain() as CollectRequested[];
      h.provider.createErrors = [httpError(status)];
      await expect(handle(msg!, h.ctx)).rejects.toThrow(String(status));
      const run = await viaQueue(msg!, h.ctx);
      expect(run).toEqual({ deliveries: 1, acked: true });
      expect(h.provider.createCalls).toBe(1 + msg!.targetIds.length);
      expect(h.count('SELECT COUNT(*) n FROM measurements')).toBe(msg!.targetIds.length);
    });
  }

  for (const status of [502, 504, 520, 521, 522, 523, 524]) {
    it(`gateway HTTP ${status} is an unknown outcome: round skipped with an error log, acked, never POSTed again`, async () => {
      const h = await harness();
      await h.tick();
      const [msg] = h.bus.drain() as CollectRequested[];
      const first = msg!.targetIds[0]!;
      h.provider.createErrors = [httpError(status)];
      const run = await viaQueue(msg!, h.ctx);
      expect(run).toEqual({ deliveries: 1, acked: true });
      expect(h.log.entries.some((e) => e.level === 'error' && e.message.includes('outcome unknown') && String(e.fields?.error).includes(String(status)))).toBe(true);
      // A later delivery of the same message (e.g. a duplicate) still does not POST for that target.
      await handle(msg!, h.ctx);
      expect(h.provider.createCalls).toBe(msg!.targetIds.length);
      expect(h.count('SELECT COUNT(*) n FROM measurements WHERE target_id = ?', first)).toBe(0);
      expect(h.count('SELECT COUNT(*) n FROM measurements')).toBe(msg!.targetIds.length - 1);
    });
  }
});

describe('rate limits without a retry time', () => {
  it('back off exponentially, carrying the count on the deferred message, until the round is skipped', async () => {
    const h = await harness();
    await h.tick();
    const first = (h.bus.drain() as CollectRequested[])[0]!;
    h.provider.createErrors = Array.from({ length: 10 }, () => rateLimited(null));
    const handle = module.handlers!['collect.requested']!;
    let msg: CollectRequested | undefined = first;
    const delays: number[] = [];
    const ids: string[] = [];
    while (msg) {
      await handle(msg, h.ctx);
      const next = h.bus.delayed.at(-1);
      if (!next || next.message === msg || next.message.id === msg.id || ids.includes(next.message.id)) break;
      delays.push(next.delaySeconds!);
      ids.push(next.message.id);
      msg = next.message as CollectRequested;
      h.clock.advanceMinutes(next.delaySeconds! / 60);
    }
    // 1, 2, 4, 8, 16 minutes (+1 s); the 30-minute step would pass the next hourly round.
    expect(delays).toEqual([61, 121, 241, 481, 961]);
    expect(ids.map((id) => id.split(':')[0])).toEqual(['rl1', 'rl2', 'rl3', 'rl4', 'rl5']);
    expect(h.log.entries.some((e) => e.message.includes('round skipped'))).toBe(true);
    expect(h.provider.createCalls).toBe(6);
  });
});

describe('never measure from an excluded network', () => {
  it('a result from a probe on an excluded ASN is stored as failed, with no path, and not recorded as the slot probe', async () => {
    const h = await harness();
    await h.tick();
    await h.deliver();
    const first = h.provider.created[0]!;
    h.provider.results.set(first.ref, (request) => ({
      status: 'finished',
      raw: {},
      results: request.probes.map((p, i) =>
        okResult({ asn: i === 0 ? AMAZON[0]! : (p.asn ?? null), city: p.city, country: p.country ?? null, network: null }),
      ),
    }));
    await h.tick('2026-12-24T05:01:00Z');
    await h.deliver();
    const { target_id: targetId } = h.db.sqlite.prepare('SELECT target_id FROM measurements WHERE provider_ref = ?').get(first.ref) as { target_id: string };
    const bad = h.db.sqlite.prepare('SELECT status, path_id, loss_pct, reached, source_id FROM samples WHERE target_id = ? AND probe_asn = ?').all(targetId, AMAZON[0]!) as {
      status: string;
      path_id: number | null;
      loss_pct: number | null;
      reached: number | null;
      source_id: string;
    }[];
    expect(bad).toHaveLength(1);
    expect(bad[0]).toMatchObject({ status: 'failed', path_id: null, loss_pct: null, reached: null });
    const slot = await h.ctx.repos.sources.get(bad[0]!.source_id);
    expect(slot!.lastProbe?.asn).not.toBe(AMAZON[0]);
    expect(h.log.entries.some((e) => e.level === 'error' && e.message.includes('excluded network'))).toBe(true);
  });
});

describe('D1 and provider economy', () => {
  it('the probe list is cached by provider key across provider instances', async () => {
    clearProbeCache();
    const a = new FakeProbeProvider(probeList());
    const b = new FakeProbeProvider(probeList());
    const now = Date.parse('2026-12-24T05:00:00Z');
    await cachedProbes(a, now);
    await cachedProbes(b, now + 60_000);
    expect(a.listCalls + b.listCalls).toBe(1);
    await cachedProbes(b, now + 16 * 60_000);
    expect(b.listCalls).toBe(1);
  });

  it('the slot probe is recorded only when it changed', async () => {
    const h = await harness();
    let calls = 0;
    const record = h.ctx.repos.sources.recordProbe.bind(h.ctx.repos.sources);
    h.ctx.repos.sources.recordProbe = async (...args) => {
      calls += 1;
      return record(...args);
    };
    await h.tick();
    await h.deliver();
    await h.tick('2026-12-24T05:01:00Z');
    await h.deliver();
    expect(calls).toBe(PRIMARIES);
    calls = 0;
    await h.tick('2026-12-24T06:00:00Z');
    await h.deliver();
    await h.tick('2026-12-24T06:01:00Z');
    await h.deliver();
    expect(calls).toBe(0);
  });

  it('the fetch sweep runs even when scheduling fails', async () => {
    const h = await harness();
    await h.tick();
    await h.deliver();
    h.ctx.repos.campaigns.list = async () => {
      throw new Error('D1 unavailable');
    };
    await h.tick('2026-12-24T05:01:00Z');
    expect((h.bus.drain() as CollectRequested[]).filter((m) => m.stage === 'fetch')).toHaveLength(TARGETS);
    expect(h.log.entries.some((e) => e.level === 'error' && e.message.includes('scheduling failed'))).toBe(true);
  });

  it('scheduling runs even when the fetch sweep fails', async () => {
    const h = await harness();
    h.ctx.repos.measurements.listDue = async () => {
      throw new Error('D1 unavailable');
    };
    await h.tick();
    expect(h.bus.drain()).toHaveLength(TARGETS);
    expect(h.log.entries.some((e) => e.level === 'error' && e.message.includes('fetch sweep failed'))).toBe(true);
  });
});

describe('fetch sweep with more than a page of measurements past the attempt cap', () => {
  it('rows waiting to be given up do not crowd pending rows out of the sweep', async () => {
    const h = await harness();
    const settings = await h.ctx.settings.all();
    const maxAttempts = settings['collect.max_fetch_attempts'];
    const target = plan.targets[0]!;
    const base = {
      targetId: target.id,
      sourceIds: [] as string[],
      mode: 'baseline' as const,
      reason: 'scheduled' as const,
      requestId: null,
      requestedAt: '2026-12-24T03:00:00.000Z',
      status: 'pending' as const,
      error: null,
    };
    // More past-cap rows than one sweep page, all due before the pending ones.
    const stale = FETCH_SWEEP_LIMIT + 20;
    for (let i = 0; i < stale; i++) {
      await h.ctx.repos.measurements.create({
        ...base,
        id: `stale-${String(i).padStart(3, '0')}`,
        providerRef: `stale-${i}`,
        attempts: maxAttempts,
        nextFetchAt: '2026-12-24T04:00:00.000Z',
      });
    }
    const fresh = ['fresh-1', 'fresh-2', 'fresh-3'];
    for (const id of fresh) {
      await h.ctx.repos.measurements.create({ ...base, id, providerRef: id, attempts: 0, nextFetchAt: '2026-12-24T04:30:00.000Z' });
    }

    const first = await sweepDueFetches(h.ctx, new Date('2026-12-24T05:00:00Z'));
    expect(first.failed).toBe(MAX_FAILURES_PER_TICK);
    expect(first.enqueued).toBe(0);
    h.bus.drain();

    // Next tick: the pending rows are claimed although past-cap rows are still waiting.
    const second = await sweepDueFetches(h.ctx, new Date('2026-12-24T05:01:00Z'));
    const fetches = (h.bus.drain() as CollectRequested[]).filter((m) => m.stage === 'fetch').map((m) => m.measurementId);
    expect(fetches.sort()).toEqual(fresh);
    expect(second.enqueued).toBe(fresh.length);
    expect(second.failed).toBe(MAX_FAILURES_PER_TICK);

    // The past-cap rows are still all given up in the end.
    for (let i = 2; i < 2 + Math.ceil(stale / MAX_FAILURES_PER_TICK) + 2; i++) {
      await sweepDueFetches(h.ctx, new Date(Date.parse('2026-12-24T05:00:00Z') + i * 60_000));
    }
    expect(h.count(`SELECT COUNT(*) n FROM measurements WHERE status = 'failed' AND id LIKE 'stale-%'`)).toBe(stale);
  });
});
