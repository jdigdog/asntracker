import {
  makeMessage,
  type Asn,
  type BgpStateInput,
  type BgpUpdateInput,
  type Hop,
  type IncidentSummary,
  type ModuleContext,
  type OriginLookup,
  type QueueMessage,
  type SampleInput,
  type SqlDatabase,
  type SqlResult,
  type SqlStatement,
  type WorkerModule,
} from '@routemon/contracts';
import { loadScenario } from '@routemon/contracts/fixtures';
import { FakeBus, captureLogger, createTestContext, createTestDb, fixedClock, type TestDatabase } from '@routemon/contracts/testing';
import { createRepositories, createSettingsReader, loadSeed } from '@routemon/storage';
import { describe, expect, it } from 'vitest';
import { createHopEnricher } from './enrichment';
import { createDetectorModule } from './index';

/* ---------- scenario data ---------- */

interface ScenarioSample extends Omit<SampleInput, 'pathId'> {
  key: string;
  pathKey: string;
}
interface Scenario {
  seed: unknown;
  targetId: string;
  originLookup: { prefix: string; origin: number; from: string | null; to: string | null }[];
  watchedPrefixes: { prefix: string; parentRange: string; regionId: string; origin: 'published' | 'discovered' }[];
  paths: Record<string, { hops: Hop[]; ipHash: string; asHash: string | null }>;
  samples: ScenarioSample[];
  bgpStates: BgpStateInput[];
  bgpUpdates: BgpUpdateInput[];
}
interface ExpectedEvent {
  type: string;
  severity: string;
  regionId: string;
  sourceId: string | null;
  targetId: string | null;
  prefix: string | null;
  occurredAt: string;
  sampleKey: string | null;
}

const fixtures = loadScenario();
const scenario = fixtures.scenario as unknown as Scenario;
const expectedEvents = fixtures.expectedEvents as unknown as {
  baselines: { sourceId: string; targetId: string; asHashes: string[] }[];
  events: ExpectedEvent[];
};
const expectedIncidents = fixtures.expectedIncidents as unknown as { incidents: { anchorType: string; summary: IncidentSummary }[] };

const SEED_AT = '2027-01-07T16:00:00Z';
const START = Date.parse(SEED_AT);
const END = Date.parse('2027-01-09T18:30:00Z');

/* ---------- query counting ---------- */

class CountingStatement implements SqlStatement {
  constructor(
    readonly inner: SqlStatement,
    private readonly counter: { n: number },
  ) {}
  bind(...values: unknown[]): SqlStatement {
    return new CountingStatement(this.inner.bind(...values), this.counter);
  }
  first<T>(): Promise<T | null> {
    this.counter.n += 1;
    return this.inner.first<T>();
  }
  all<T>(): Promise<SqlResult<T>> {
    this.counter.n += 1;
    return this.inner.all<T>();
  }
  run<T>(): Promise<SqlResult<T>> {
    this.counter.n += 1;
    return this.inner.run<T>();
  }
}

export function countingDb(db: TestDatabase): SqlDatabase & { counter: { n: number } } {
  const counter = { n: 0 };
  return {
    counter,
    prepare: (q) => new CountingStatement(db.prepare(q), counter),
    batch: <T,>(stmts: SqlStatement[]) => {
      counter.n += stmts.length;
      return db.batch<T>(stmts.map((s) => (s as CountingStatement).inner));
    },
  };
}

/* ---------- origin lookup fake (table from the scenario) ---------- */

const ipv4 = (a: string) => a.split('.').reduce((n, o) => n * 256 + Number(o), 0);
function inPrefix(address: string, prefix: string): boolean {
  if (address.includes(':')) return false;
  const [net, len] = prefix.split('/') as [string, string];
  const bits = Number(len);
  const size = 2 ** (32 - bits);
  return Math.floor(ipv4(address) / size) === Math.floor(ipv4(net) / size);
}

export class TableOriginLookup implements OriginLookup {
  calls = 0;
  constructor(private readonly table: Scenario['originLookup']) {}
  async originAt(address: string, at: string): Promise<Asn | null> {
    this.calls += 1;
    const t = Date.parse(at);
    const hit = this.table
      .filter((r) => inPrefix(address, r.prefix))
      .filter((r) => (r.from === null || Date.parse(r.from) <= t) && (r.to === null || t < Date.parse(r.to)))
      .sort((a, b) => Number(b.prefix.split('/')[1]) - Number(a.prefix.split('/')[1]))[0];
    return hit?.origin ?? null;
  }
}

/* ---------- replay ---------- */

interface Step {
  at: number;
  kind: 'state' | 'updates' | 'sample' | 'tick';
  index: number;
}

export interface Replay {
  db: TestDatabase;
  bus: FakeBus;
  delivered: QueueMessage[];
  sampleKeys: Map<number, string>;
  /** D1 queries per delivered message / tick. */
  costs: { sample: number[]; bgp: number[]; tick: number[] };
  redeliver(): Promise<void>;
  module: WorkerModule;
}

export async function replay(options: { enrich?: boolean } = {}): Promise<Replay> {
  const db = createTestDb();
  const counted = countingDb(db);
  const repos = createRepositories(counted);
  const bus = new FakeBus();
  const clock = fixedClock(SEED_AT);
  const origins = new TableOriginLookup(scenario.originLookup);
  const enricher = createHopEnricher(origins, { name: async (asn) => `Example AS ${asn}` });
  const module = createDetectorModule({ enricher: () => (options.enrich === false ? null : enricher) });
  const newCtx = (): ModuleContext => createTestContext({ repos, settings: createSettingsReader(repos.settings), bus, clock, log: captureLogger() });

  await loadSeed(repos, scenario.seed, { now: SEED_AT });
  const campaignId = (scenario.seed as { campaign: { id: string } }).campaign.id;
  for (const w of scenario.watchedPrefixes) {
    await repos.watchedPrefixes.upsert({ campaignId, prefix: w.prefix, parentRange: w.parentRange, regionId: w.regionId, origin: w.origin, firstSeenAt: SEED_AT, lastSeenAt: SEED_AT, active: true });
  }

  const steps: Step[] = [
    ...scenario.bgpStates.map((s, index) => ({ at: Date.parse(s.polledAt), kind: 'state' as const, index })),
    ...scenario.bgpUpdates.map((u, index) => ({ at: Date.parse(u.observedAt), kind: 'updates' as const, index })),
    ...scenario.samples.map((s, index) => ({ at: Date.parse(s.measuredAt), kind: 'sample' as const, index })),
  ];
  for (let t = START; t <= END; t += 60_000) steps.push({ at: t, kind: 'tick', index: 0 });
  const order = { state: 0, updates: 1, sample: 2, tick: 3 };
  steps.sort((a, b) => a.at - b.at || order[a.kind] - order[b.kind] || a.index - b.index);

  const delivered: QueueMessage[] = [];
  const sampleKeys = new Map<number, string>();
  const costs = { sample: [] as number[], bgp: [] as number[], tick: [] as number[] };
  const measure = async (bucket: number[], fn: () => Promise<void>) => {
    const before = counted.counter.n;
    await fn();
    bucket.push(counted.counter.n - before);
  };
  const deliver = async (m: QueueMessage, bucket: number[] | null) => {
    const ctx = newCtx();
    const run = async () => {
      if (m.type === 'sample.ingested') await module.handlers!['sample.ingested']!(m, ctx);
      else if (m.type === 'bgp.ingested') await module.handlers!['bgp.ingested']!(m, ctx);
    };
    if (bucket) await measure(bucket, run);
    else await run();
  };

  for (const step of steps) {
    clock.set(new Date(step.at));
    if (step.kind === 'tick') {
      await measure(costs.tick, () => module.onCron!(newCtx(), new Date(step.at)));
      continue;
    }
    if (step.kind === 'state') {
      const s = scenario.bgpStates[step.index]!;
      const id = await repos.bgpStates.insert(s);
      const m = makeMessage('bgp.ingested', { id: `bgp:state:${id}`, emittedAt: s.polledAt, campaignId, kind: 'state', prefix: s.prefix, regionId: s.regionId, bgpStateId: id });
      delivered.push(m);
      await deliver(m, costs.bgp);
      continue;
    }
    if (step.kind === 'updates') {
      const u = scenario.bgpUpdates[step.index]!;
      const ids = await repos.bgpUpdates.insertBatch([u]);
      if (ids.length === 0) continue;
      const m = makeMessage('bgp.ingested', { id: `bgp:updates:${ids[0]}`, emittedAt: u.observedAt, campaignId, kind: 'updates', prefix: u.prefix, regionId: u.regionId, updateIds: ids });
      delivered.push(m);
      await deliver(m, costs.bgp);
      continue;
    }
    // A sample, stored the way the collector stores it, then announced.
    const { key, pathKey, ...s } = scenario.samples[step.index]!;
    const p = scenario.paths[pathKey]!;
    const path = await repos.paths.insertIfAbsent({ ipHash: p.ipHash, asHash: p.asHash, hops: p.hops, hopCount: p.hops.length, firstSeenAt: s.measuredAt, enrichedAt: null });
    const inserted = await repos.samples.insertIfAbsent({ ...s, pathId: path.id });
    sampleKeys.set(inserted.id, key);
    const m = makeMessage('sample.ingested', {
      id: `sample:${inserted.id}`,
      emittedAt: s.measuredAt,
      campaignId,
      sampleId: inserted.id,
      targetId: s.targetId,
      sourceId: s.sourceId,
      regionId: s.regionId,
      pathId: path.id,
    });
    delivered.push(m);
    await deliver(m, costs.sample);
  }

  return {
    db,
    bus,
    delivered,
    sampleKeys,
    costs,
    module,
    async redeliver() {
      for (const m of delivered) await deliver(m, null);
      for (let t = END - 30 * 60_000; t <= END; t += 60_000) {
        clock.set(new Date(t));
        await module.onCron!(newCtx(), new Date(t));
      }
    },
  };
}

/* ---------- comparisons ---------- */

type Row = Record<string, unknown>;
const rows = (db: TestDatabase, table: string, order: string) => db.sqlite.prepare(`SELECT * FROM ${table} ORDER BY ${order}`).all() as Row[];

function actualEvents(r: Replay): ExpectedEvent[] {
  return rows(r.db, 'events', 'occurred_at, id').map((e) => {
    const detail = JSON.parse(String(e.detail)) as Record<string, unknown>;
    const sampleId = typeof detail.sampleId === 'number' ? detail.sampleId : null;
    return {
      type: String(e.type),
      severity: String(e.severity),
      regionId: String(e.region_id),
      sourceId: (e.source_id as string | null) ?? null,
      targetId: (e.target_id as string | null) ?? null,
      prefix: (e.prefix as string | null) ?? null,
      occurredAt: String(e.occurred_at),
      sampleKey: sampleId === null ? null : (r.sampleKeys.get(sampleId) ?? `unknown:${sampleId}`),
    };
  });
}

const canonical = (events: ExpectedEvent[]) =>
  [...events].sort((a, b) =>
    `${a.occurredAt}|${a.type}|${a.sourceId ?? ''}|${a.prefix ?? ''}`.localeCompare(`${b.occurredAt}|${b.type}|${b.sourceId ?? ''}|${b.prefix ?? ''}`),
  );

describe('window scenario replay', async () => {
  const r = await replay();

  it('learns each pair baseline from pre-window samples, ECMP paths included, and freezes it', () => {
    const baselines = rows(r.db, 'baselines', 'source_id, target_id');
    expect(baselines).toHaveLength(expectedEvents.baselines.length);
    for (const exp of expectedEvents.baselines) {
      const b = baselines.find((x) => x.source_id === exp.sourceId && x.target_id === exp.targetId)!;
      expect(b, exp.sourceId).toBeDefined();
      const hashes = (JSON.parse(String(b.as_hashes)) as { hash: string }[]).map((h) => h.hash);
      expect([...hashes].sort()).toEqual([...exp.asHashes].sort());
      expect(b.frozen).toBe(1);
      // 48 hourly rounds before window watch start, nothing from the window.
      expect(b.sample_count).toBe(48);
    }
  });

  it('writes exactly the expected events', () => {
    expect(canonical(actualEvents(r))).toEqual(canonical(expectedEvents.events));
  });

  it('raises no AS_PATH_SHIFT for ECMP alternation between baseline paths', () => {
    const ecmp = expectedEvents.baselines.find((b) => b.asHashes.length > 1)!;
    const shifts = actualEvents(r).filter((e) => e.type === 'AS_PATH_SHIFT' && e.sourceId === ecmp.sourceId);
    // Only the two post-flip paths, each once, although the source alternates every round.
    expect(shifts.map((e) => e.occurredAt)).toEqual(['2027-01-09T17:04:30Z', '2027-01-09T17:06:30Z']);
    expect(actualEvents(r).some((e) => e.type === 'IP_PATH_SHIFT')).toBe(false);
  });

  it('never raises LOSS from silent hops: every path has blank hops before the target', () => {
    const loss = actualEvents(r).filter((e) => e.type === 'LOSS');
    expect(loss.map((e) => e.sampleKey)).toEqual(['A@2027-01-09T17:04:00Z']);
  });

  it('closes exactly the expected incidents with the full summary', () => {
    const incidents = rows(r.db, 'incidents', 'opened_at');
    expect(incidents).toHaveLength(expectedIncidents.incidents.length);
    incidents.forEach((inc, i) => {
      const exp = expectedIncidents.incidents[i]!;
      expect(inc.status).toBe('closed');
      const summary = JSON.parse(String(inc.summary)) as IncidentSummary;
      expect(summary.incidentId).toBe(inc.id);
      expect(summary.anchorEventId).toBe(inc.anchor_event_id);
      expect({ ...summary, incidentId: exp.summary.incidentId, anchorEventId: exp.summary.anchorEventId }).toEqual(exp.summary);
      expect(inc.closed_at).toBe(exp.summary.closedAt);
      const anchor = rows(r.db, 'events', 'id').find((e) => e.id === inc.anchor_event_id)!;
      expect(anchor.type).toBe(exp.anchorType);
      // Every event of the incident points at it.
      const members = rows(r.db, 'events', 'id').filter((e) => e.incident_id === inc.id);
      expect(members.length).toBe(Object.values(exp.summary.eventCounts).reduce((a, b) => a + (b ?? 0), 0));
    });
  });

  it('emits incident.opened and incident.closed once each, the closed one carrying the summary', () => {
    const opened = r.bus.ofType('incident.opened');
    const closed = r.bus.ofType('incident.closed');
    expect(opened).toHaveLength(2);
    expect(closed).toHaveLength(2);
    const incidents = rows(r.db, 'incidents', 'opened_at');
    expect(closed.map((m) => m.incidentId)).toEqual(incidents.map((i) => i.id));
    closed.forEach((m, i) => expect(m.summary).toEqual(JSON.parse(String(incidents[i]!.summary))));
    expect(opened[0]!.anchorEventId).toBe(incidents[0]!.anchor_event_id);
  });

  it('enriches every path once, with origins taken at measurement time', () => {
    const paths = rows(r.db, 'paths', 'id');
    expect(paths.every((p) => p.enriched_at !== null)).toBe(true);
    // Enrichment agreed with the stored hop ASNs, so no extra path rows were needed.
    expect(paths).toHaveLength(Object.keys(scenario.paths).length);
    const hops = JSON.parse(String(paths[0]!.hops)) as Hop[];
    expect(hops.filter((h) => h.answered).every((h) => h.asnName === `Example AS ${h.asn}`)).toBe(true);
  });

  it('is idempotent: redelivering every message and re-running the cron changes no row', async () => {
    const before = { events: rows(r.db, 'events', 'id'), incidents: rows(r.db, 'incidents', 'id'), baselines: rows(r.db, 'baselines', 'source_id, target_id') };
    const sentBefore = new Set(r.bus.sent.map((m) => m.id));
    await r.redeliver();
    expect(rows(r.db, 'events', 'id')).toEqual(before.events);
    expect(rows(r.db, 'incidents', 'id')).toEqual(before.incidents);
    expect(rows(r.db, 'baselines', 'source_id, target_id')).toEqual(before.baselines);
    expect(r.bus.sent.every((m) => sentBefore.has(m.id))).toBe(true);
  });

  it('replaying the scenario twice from scratch yields identical rows', async () => {
    const a = await replay();
    const b = await replay();
    for (const [table, order] of [
      ['events', 'id'],
      ['incidents', 'id'],
      ['baselines', 'source_id, target_id'],
      ['paths', 'id'],
    ] as const) {
      expect(rows(b.db, table, order), table).toEqual(rows(a.db, table, order));
    }
  });

  it('gives the same events and incidents without enrichment', async () => {
    const plain = await replay({ enrich: false });
    expect(canonical(actualEvents(plain))).toEqual(canonical(expectedEvents.events));
    expect(rows(plain.db, 'incidents', 'opened_at').map((i) => JSON.parse(String(i.summary)).eventCounts)).toEqual(
      expectedIncidents.incidents.map((i) => i.summary.eventCounts),
    );
  });

  it('stays inside the D1 query budget per message and per tick', () => {
    const max = (xs: number[]) => Math.max(...xs);
    // Consumer batches hold up to 50 messages; Workers Paid allows 1,000 queries per invocation.
    expect(max(r.costs.sample) * 50).toBeLessThan(1000);
    expect(max(r.costs.bgp) * 50).toBeLessThan(1000);
    expect(max(r.costs.tick)).toBeLessThan(200);
    console.log('detector D1 queries', {
      sampleMax: max(r.costs.sample),
      sampleMean: Math.round((r.costs.sample.reduce((a, b) => a + b, 0) / r.costs.sample.length) * 10) / 10,
      bgpMax: max(r.costs.bgp),
      tickMax: max(r.costs.tick),
      tickMean: Math.round((r.costs.tick.reduce((a, b) => a + b, 0) / r.costs.tick.length) * 10) / 10,
    });
  });
});
