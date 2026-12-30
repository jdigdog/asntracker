import {
  IncidentSummary as IncidentSummarySchema,
  makeMessage,
  type Asn,
  type BgpPollProvider,
  type BgpStateInput,
  type BgpUpdateInput,
  type Hop,
  type IncidentSummary,
  type NarrationRequest,
  type Narrator,
  type OriginLookup,
  type Providers,
  type RoutesContext,
  type SampleInput,
} from '@routemon/contracts';
import { loadScenario } from '@routemon/contracts/fixtures';
import { FakeRawStore, TEST_CONFIG, captureLogger, createTestDb, fixedClock, type TestDatabase } from '@routemon/contracts/testing';
import { createRepositories, loadSeed } from '@routemon/storage';
import { describe, expect, it } from 'vitest';
import { MODULES } from '../index';
import { FakeStream, deployment, queueName, type Deployment } from './harness';

/**
 * End-to-end replay of fixtures/scenarios/window-basic through the worker's real wiring:
 * MODULES from index.ts, the context composition index.ts uses, runtime.runCron for every
 * minute of the timeline and runtime.dispatchBatch for every queue message. Only the edges are
 * fake:
 *
 *  - probe: none. Samples are written the way the collector writes them (path insertIfAbsent,
 *    samples insertIfAbsent) and announced with sample.ingested on the sample queue.
 *  - bgpPoll: serves the scenario's bgp states; the bgp module's poller stores them and emits
 *    bgp.ingested on its own cadence. Before the scenario's first state, the first state is
 *    served as the table the collectors held then.
 *  - bgpStream: the bgp module's stream listener (a Durable Object, armed by the bgp cron) opens
 *    it around the window; the scenario's updates are pushed into it at their observation time.
 *  - origins / asnNames: the scenario's origin table, through the detector's runtime enricher.
 *  - narrator: records calls (no module narrates yet).
 */

/* ---------- scenario ---------- */

interface ScenarioSample extends Omit<SampleInput, 'pathId'> {
  key: string;
  pathKey: string;
}
interface Scenario {
  seed: { campaign: { id: string } };
  targetId: string;
  originLookup: { prefix: string; origin: number; from: string | null; to: string | null }[];
  watchedPrefixes: { prefix: string; parentRange: string; regionId: string; origin: 'published' | 'discovered' }[];
  paths: Record<string, { hops: Hop[]; ipHash: string; asHash: string | null }>;
  samples: ScenarioSample[];
  bgpStates: BgpStateInput[];
  bgpUpdates: BgpUpdateInput[];
}

const fixtures = loadScenario();
const scenario = fixtures.scenario as unknown as Scenario;
const expectedEvents = fixtures.expectedEvents as unknown as { events: { type: string; occurredAt: string; sourceId: string | null; prefix: string | null }[] };
const expectedIncidents = fixtures.expectedIncidents as unknown as { incidents: { anchorType: string; summary: IncidentSummary }[] };
const campaignId = scenario.seed.campaign.id;
const ENV = 'staging';

const SEED_AT = '2027-01-07T16:00:00Z';
const START = Date.parse(SEED_AT);
/** Past window end plus margin, so the stream listener is seen to stop. */
const END = Date.parse('2027-01-09T20:05:00Z');
const MINUTE = 60_000;

/* ---------- fake providers ---------- */

const ipv4 = (a: string) => a.split('.').reduce((n, o) => n * 256 + Number(o), 0);
function inPrefix(address: string, prefix: string): boolean {
  if (address.includes(':')) return false;
  const [net, len] = prefix.split('/') as [string, string];
  const size = 2 ** (32 - Number(len));
  return Math.floor(ipv4(address) / size) === Math.floor(ipv4(net) / size);
}

class TableOrigins implements OriginLookup {
  calls = 0;
  async originAt(address: string, at: string): Promise<Asn | null> {
    this.calls += 1;
    const t = Date.parse(at);
    const hit = scenario.originLookup
      .filter((r) => inPrefix(address, r.prefix))
      .filter((r) => (r.from === null || Date.parse(r.from) <= t) && (r.to === null || t < Date.parse(r.to)))
      .sort((a, b) => Number(b.prefix.split('/')[1]) - Number(a.prefix.split('/')[1]))[0];
    return hit?.origin ?? null;
  }
}

/** Answers with the latest scenario state at the clock's time. */
class ScenarioPoll implements BgpPollProvider {
  readonly key = 'fake-poll';
  calls = 0;
  private readonly states: BgpStateInput[];
  constructor(private readonly now: () => Date) {
    this.states = [...scenario.bgpStates].sort((a, b) => Date.parse(a.polledAt) - Date.parse(b.polledAt));
  }
  async routesForPrefix(prefix: string, context: RoutesContext): Promise<{ state: BgpStateInput; raw: unknown }> {
    this.calls += 1;
    const t = this.now().getTime();
    const mine = this.states.filter((s) => s.prefix === prefix);
    if (mine.length === 0) throw new Error(`no scenario state for ${prefix}`);
    const latest = mine.filter((s) => Date.parse(s.polledAt) <= t).at(-1);
    const state = latest ?? { ...mine[0]!, polledAt: new Date(Math.floor(t / MINUTE) * MINUTE).toISOString().replace('.000Z', 'Z') };
    return { state: { ...state, regionId: context.regionId }, raw: { fake: true } };
  }
  async prefixesWithin(range: string): Promise<string[]> {
    return scenario.watchedPrefixes.filter((w) => w.parentRange === range).map((w) => w.prefix);
  }
}

class RecordingNarrator implements Narrator {
  readonly key = 'fake-narrator';
  readonly requests: NarrationRequest[] = [];
  async narrate(request: NarrationRequest) {
    this.requests.push(request);
    return { text: `incident ${request.summary.incidentId}`, model: request.model, promptVersion: request.promptVersion };
  }
}

/* ---------- replay ---------- */

interface Replay {
  db: TestDatabase;
  dep: Deployment;
  stream: FakeStream;
  poll: ScenarioPoll;
  origins: TableOrigins;
  narrator: RecordingNarrator;
  log: ReturnType<typeof captureLogger>;
  sampleKeys: Map<number, string>;
  cronTicks: number;
}

let replays = 0;

async function replay(): Promise<Replay> {
  const db = createTestDb();
  const repos = createRepositories(db);
  const clock = fixedClock(SEED_AT);
  const log = captureLogger();
  const stream = new FakeStream();
  const poll = new ScenarioPoll(() => clock.now());
  const origins = new TableOrigins();
  const narrator = new RecordingNarrator();
  const providers: Providers = {
    probe: null,
    bgpPoll: poll,
    bgpStream: stream,
    narrator,
    origins,
    asnNames: { name: async (asn) => `Example AS ${asn}` },
  };
  const dep = deployment({
    modules: MODULES,
    db,
    providers,
    raw: new FakeRawStore(),
    clock,
    log,
    config: { ...TEST_CONFIG, environment: ENV },
    scope: `replay-${++replays}`,
  });

  await loadSeed(repos, scenario.seed, { now: SEED_AT });
  // This replay checks window listening; daily pre-window stream runs are covered in listener.test.ts.
  await repos.settings.set('bgp.stream.daily_runs_utc', [], 'test', SEED_AT);
  // The watch list as the bgp module's refresh leaves it; the poller keeps it fresh from here.
  for (const w of scenario.watchedPrefixes) {
    await repos.watchedPrefixes.upsert({ campaignId, prefix: w.prefix, parentRange: w.parentRange, regionId: w.regionId, origin: w.origin, firstSeenAt: SEED_AT, lastSeenAt: SEED_AT, active: true });
  }

  type Step = { at: number; kind: 'tick' | 'update' | 'sample'; index: number };
  const steps: Step[] = [
    ...scenario.bgpUpdates.map((u, index) => ({ at: Date.parse(u.observedAt), kind: 'update' as const, index })),
    ...scenario.samples.map((s, index) => ({ at: Date.parse(s.measuredAt), kind: 'sample' as const, index })),
  ];
  for (let t = START; t <= END; t += MINUTE) steps.push({ at: t, kind: 'tick', index: 0 });
  const order = { tick: 0, update: 1, sample: 2 };
  steps.sort((a, b) => a.at - b.at || order[a.kind] - order[b.kind] || a.index - b.index);

  const sampleKeys = new Map<number, string>();
  let cronTicks = 0;
  for (const step of steps) {
    clock.set(new Date(step.at));
    // Durable Object alarms due by now fire before anything else at this instant.
    await dep.namespace.fireAlarms(step.at);
    await dep.drain();
    if (step.kind === 'tick') {
      await dep.cron(new Date(step.at));
      cronTicks += 1;
      continue;
    }
    if (step.kind === 'update') {
      await stream.push([scenario.bgpUpdates[step.index]!]);
      continue;
    }
    // A sample, stored the way the collector stores it, then announced on the sample queue.
    const { key, pathKey, ...s } = scenario.samples[step.index]!;
    const p = scenario.paths[pathKey]!;
    const ctx = dep.newContext();
    const path = await ctx.repos.paths.insertIfAbsent({ ipHash: p.ipHash, asHash: p.asHash, hops: p.hops, hopCount: p.hops.length, firstSeenAt: s.measuredAt, enrichedAt: null });
    const inserted = await ctx.repos.samples.insertIfAbsent({ ...s, pathId: path.id });
    sampleKeys.set(inserted.id, key);
    await ctx.bus.sendBatch([
      makeMessage('sample.ingested', {
        id: `sample:${inserted.id}`,
        emittedAt: s.measuredAt,
        campaignId,
        sampleId: inserted.id,
        targetId: s.targetId,
        sourceId: s.sourceId,
        regionId: s.regionId,
        pathId: path.id,
      }),
    ]);
    await dep.drain();
  }
  await dep.drain();
  return { db, dep, stream, poll, origins, narrator, log, sampleKeys, cronTicks };
}

/* ---------- comparisons ---------- */

type Row = Record<string, unknown>;
const rows = (db: TestDatabase, table: string, order: string) => db.sqlite.prepare(`SELECT * FROM ${table} ORDER BY ${order}`).all() as Row[];

const eventKey = (e: { occurredAt: string; type: string; sourceId: string | null; prefix: string | null }) => `${e.occurredAt}|${e.type}|${e.sourceId ?? ''}|${e.prefix ?? ''}`;

describe('end-to-end replay: window-basic through the worker wiring', async () => {
  const started = Date.now();
  const r = await replay();
  const elapsedMs = Date.now() - started;

  it('delivers every queue message without retries or dead letters', () => {
    expect(r.dep.queues.retried).toEqual([]);
    expect(r.dep.queues.deadLetters).toEqual([]);
    expect(r.dep.queues.size).toBe(0);
    expect(r.dep.queues.delivered.length).toBe(r.dep.queues.sent.length);
    expect(r.log.entries.filter((e) => e.level === 'error')).toEqual([]);
    expect(r.cronTicks).toBe((END - START) / MINUTE + 1);
  });

  it('stores bgp states through the poller and stream updates through the listener', () => {
    const states = rows(r.db, 'bgp_state', 'polled_at');
    const scenarioTimes = new Set(scenario.bgpStates.map((s) => Date.parse(s.polledAt)));
    // Every scenario state was polled and stored once, at its own time.
    expect(states.filter((s) => scenarioTimes.has(Date.parse(String(s.polled_at))))).toHaveLength(scenario.bgpStates.length);
    const updates = rows(r.db, 'bgp_updates', 'observed_at');
    expect(updates.map((u) => u.message_key)).toEqual(scenario.bgpUpdates.map((u) => u.messageKey));
    const bgpMessages = r.dep.queues.ofType('bgp.ingested');
    expect(bgpMessages.filter((m) => m.kind === 'state')).toHaveLength(states.length);
    expect(bgpMessages.filter((m) => m.kind === 'updates').flatMap((m) => m.updateIds ?? [])).toHaveLength(updates.length);
    expect(rows(r.db, 'coverage_gaps', 'started_at')).toEqual([]);
  });

  it('opens the stream around the window with the campaign filter and closes it after', () => {
    expect(r.stream.subscriptions).toHaveLength(1);
    const sub = r.stream.subscriptions[0]!;
    const seed = scenario.seed as unknown as { campaign: { published_ranges: { prefix: string }[] }; regions: { asn: number }[] };
    expect(sub.filter.asnsInPath).toEqual([...new Set(seed.regions.map((x) => x.asn))].sort((a, b) => a - b));
    expect(sub.filter.prefixes).toEqual(seed.campaign.published_ranges.map((x) => x.prefix).sort());
    expect(sub.closed).toBe(true);
    const connected = r.log.entries.filter((e) => e.message === 'bgp: stream connected');
    const stopped = r.log.entries.filter((e) => e.message === 'bgp: stream listener stopped');
    expect(connected).toHaveLength(1);
    expect(stopped).toHaveLength(1);
    expect(r.dep.namespace.requests.every((q) => q.method === 'POST' && q.path === '/arm')).toBe(true);
  });

  it('writes exactly the expected events', () => {
    const actual = rows(r.db, 'events', 'occurred_at, id').map((e) => ({
      type: String(e.type),
      occurredAt: String(e.occurred_at),
      sourceId: (e.source_id as string | null) ?? null,
      prefix: (e.prefix as string | null) ?? null,
    }));
    expect(actual.map(eventKey).sort()).toEqual(expectedEvents.events.map(eventKey).sort());
  });

  it('opens and closes exactly the expected incidents with the full summary', () => {
    const incidents = rows(r.db, 'incidents', 'opened_at');
    expect(incidents).toHaveLength(expectedIncidents.incidents.length);
    incidents.forEach((inc, i) => {
      const exp = expectedIncidents.incidents[i]!;
      expect(inc.status).toBe('closed');
      expect(inc.campaign_id).toBe(campaignId);
      const summary = JSON.parse(String(inc.summary)) as IncidentSummary;
      expect({ ...summary, incidentId: exp.summary.incidentId, anchorEventId: exp.summary.anchorEventId }).toEqual(exp.summary);
      const anchor = rows(r.db, 'events', 'id').find((e) => e.id === inc.anchor_event_id)!;
      expect(anchor.type).toBe(exp.anchorType);
    });
  });

  it('emits the narrative inputs: incident.opened then incident.closed with the summary, each delivered once', () => {
    const incidents = rows(r.db, 'incidents', 'opened_at');
    const opened = r.dep.queues.ofType('incident.opened');
    const closed = r.dep.queues.ofType('incident.closed');
    expect(opened.map((m) => m.incidentId)).toEqual(incidents.map((i) => i.id));
    expect(closed.map((m) => m.incidentId)).toEqual(incidents.map((i) => i.id));
    opened.forEach((m, i) => expect(m.anchorEventId).toBe(incidents[i]!.anchor_event_id));
    closed.forEach((m, i) => {
      // The narrator's input is the closed message's summary: valid against the contract and
      // equal to the stored one.
      expect(IncidentSummarySchema.safeParse(m.summary).success).toBe(true);
      expect(m.summary).toEqual(JSON.parse(String(incidents[i]!.summary)));
      expect(m.regionId).toBe(incidents[i]!.region_id);
    });
    const delivered = r.dep.queues.delivered.filter((m) => m.type === 'incident.opened' || m.type === 'incident.closed');
    expect(delivered).toHaveLength(opened.length + closed.length);
    // Sent on the queues wrangler.toml declares.
    expect(queueName('incident.closed', ENV)).toBe('routemon-incident-closed-staging');
  });

  it('enriches hops through the runtime enricher', () => {
    const paths = rows(r.db, 'paths', 'id');
    expect(paths.every((p) => p.enriched_at !== null)).toBe(true);
    expect(r.origins.calls).toBeGreaterThan(0);
    const hops = JSON.parse(String(paths[0]!.hops)) as Hop[];
    expect(hops.filter((h) => h.answered).every((h) => h.asnName === `Example AS ${h.asn}`)).toBe(true);
  });

  it('is deterministic: a second replay yields the same rows', async () => {
    const again = await replay();
    const strip = (xs: Row[]) => xs.map(({ id: _id, incident_id: _i, anchor_event_id: _a, summary, ...rest }) => ({ ...rest, summary: summary === undefined ? undefined : stripIds(summary) }));
    const stripIds = (s: unknown) => {
      if (typeof s !== 'string') return s;
      const o = JSON.parse(s) as Record<string, unknown>;
      delete o.incidentId;
      delete o.anchorEventId;
      return o;
    };
    for (const [table, order] of [
      ['events', 'occurred_at, type, source_id'],
      ['incidents', 'opened_at'],
      ['baselines', 'source_id, target_id'],
      ['paths', 'id'],
      ['bgp_state', 'id'],
      ['bgp_updates', 'id'],
    ] as const) {
      expect(strip(rows(again.db, table, order)), table).toEqual(strip(rows(r.db, table, order)));
    }
  });

  it('runs in a few seconds', () => {
    console.log('e2e replay', { elapsedMs, ticks: r.cronTicks, messages: r.dep.queues.sent.length, polls: r.poll.calls, originLookups: r.origins.calls });
    expect(elapsedMs).toBeLessThan(20_000);
  });
});
