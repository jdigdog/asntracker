/**
 * Builds fixtures/scenarios/window-basic from the rules written below. Deterministic: run
 * `npm run fixtures:scenario` and commit the output; a test fails when the files are stale.
 *
 * The scenario uses documentation values only: ASNs 64496-64511 (RFC 5398), addresses in
 * 192.0.2.0/24, 198.51.100.0/24 and 203.0.113.0/24 (RFC 5737), hosts under example.net.
 *
 * Expected events and incidents are written out by hand from the rules in
 * fixtures/README.md ("Window scenario semantics"); they are not computed by running rules.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  EVENT_SEVERITY,
  asHash,
  ipHash,
  type BgpStateInput,
  type BgpUpdateInput,
  type EventType,
  type Hop,
  type IncidentSummary,
  type SampleInput,
} from '../src/index';

const outArg = process.argv.indexOf('--out');
const OUT = outArg >= 0 && process.argv[outArg + 1] ? process.argv[outArg + 1]! : join(import.meta.dirname, '../fixtures/scenarios/window-basic');
const CAMPAIGN = 'scenario-window-basic';
const REGION_A = `${CAMPAIGN}:zz-test-1`;
const TARGET = 'target-a.example.net';
const TARGET_ID = `${CAMPAIGN}:${TARGET}:tcp:3478`;
const TADDR = '192.0.2.10';
const PREFIX = '192.0.2.0/24';
const OLD_ORIGIN = 64496;
const REGION_ASN = 64500;
const SRC = { A: `${CAMPAIGN}:src:metro-a`, B: `${CAMPAIGN}:src:metro-b`, C: `${CAMPAIGN}:src:metro-c` } as const;
const METRO = { A: 'Metro A', B: 'Metro B', C: 'Metro C' } as const;
const PROBE_ASN = { A: 64501, B: 64504, C: 64507 } as const;

const FLIP = '2027-01-09T17:03:00Z';
const MIN = 60_000;
const iso = (t: number) => new Date(t).toISOString().replace('.000Z', 'Z');
const at = (s: string) => Date.parse(s);

/* ---------- seed ---------- */

const seed = {
  _notes: ['Synthetic scenario seed. Documentation ASNs, addresses and hosts only.'],
  campaign: {
    id: CAMPAIGN,
    name: 'Synthetic window scenario',
    excluded_source_asns: [64511],
    default_probe: { type: 'mtr', protocol: 'TCP', port: 3478 },
    published_ranges: [{ scope: 'commercial', prefix: PREFIX }],
  },
  regions: [
    { name: 'Region A', aws_region: 'zz-test-1', asn: REGION_ASN, window_start: '2027-01-09T17:00:00Z', window_end: '2027-01-09T19:00:00Z', target: TARGET, source_metro: [METRO.A] },
    { name: 'Region B', aws_region: 'zz-test-2', asn: 64505, window_start: '2027-01-16T17:00:00Z', window_end: '2027-01-16T19:00:00Z', target: null, source_metro: [METRO.B] },
    { name: 'Region C', aws_region: 'zz-test-3', asn: 64509, window_start: '2027-01-23T17:00:00Z', window_end: '2027-01-23T19:00:00Z', target: null, source_metro: [METRO.C] },
  ],
  settings: {
    'cadence.baseline.mtr_minutes': 60,
    'cadence.window.mtr_minutes': 2,
    'cadence.window.margin_minutes': 60,
    'cadence.settle.mtr_minutes': 30,
    'cadence.settle.hours': 24,
    'bgp.poll.baseline_minutes': 15,
    'bgp.poll.window_minutes': 1,
    'bgp.poll.settle_minutes': 5,
    'detect.baseline.min_share': 0.05,
    'detect.loss.p95_plus_points': 2,
    'detect.latency.p95_plus_ratio': 0.2,
    'detect.incident.group_minutes': 5,
    'detect.incident.close_quiet_minutes': 10,
    'targets.learning_hours': 24,
    'budget.globalping.hourly_cap': 3000,
  },
};

/* ---------- paths ---------- */

type HopSpec = [address: string | null, asn: number | null];
const silent: HopSpec = [null, null];

function hops(spec: HopSpec[], finalLoss = 0, finalRtt = 10): Hop[] {
  return spec.map(([address, asn], i) => {
    const last = i === spec.length - 1;
    if (address === null) {
      return { ttl: i + 1, answered: false, address: null, hostname: null, asn: null, asnName: null, sent: 3, received: 0, lossPct: null, rttBestMs: null, rttAvgMs: null, rttWorstMs: null };
    }
    const rtt = last ? finalRtt : 1 + i * 1.5;
    const loss = last ? finalLoss : 0;
    return {
      ttl: i + 1,
      answered: true,
      address,
      hostname: address === TADDR ? TARGET : null,
      asn,
      asnName: null,
      sent: 3,
      received: loss > 0 ? 2 : 3,
      lossPct: loss,
      rttBestMs: Math.round((rtt - 0.3) * 10) / 10,
      rttAvgMs: rtt,
      rttWorstMs: Math.round((rtt + 0.6) * 10) / 10,
    };
  });
}

const targetBefore: HopSpec = [TADDR, OLD_ORIGIN];
const targetAfter: HopSpec = [TADDR, REGION_ASN];
const PATHS: Record<string, HopSpec[]> = {
  A_before: [['203.0.113.1', 64501], ['203.0.113.33', 64502], ['198.51.100.1', OLD_ORIGIN], silent, silent, targetBefore],
  A_after: [['203.0.113.1', 64501], ['203.0.113.65', 64503], ['198.51.100.1', OLD_ORIGIN], silent, silent, targetAfter],
  B1_before: [['203.0.113.129', 64504], ['203.0.113.33', 64502], ['198.51.100.1', OLD_ORIGIN], silent, silent, targetBefore],
  B2_before: [['203.0.113.129', 64504], ['203.0.113.161', 64506], ['198.51.100.1', OLD_ORIGIN], silent, silent, targetBefore],
  B1_after: [['203.0.113.129', 64504], ['203.0.113.33', 64502], ['198.51.100.1', OLD_ORIGIN], silent, silent, targetAfter],
  B2_after: [['203.0.113.129', 64504], ['203.0.113.161', 64506], ['198.51.100.1', OLD_ORIGIN], silent, silent, targetAfter],
  C_before: [['203.0.113.193', 64507], ['203.0.113.33', 64502], ['198.51.100.1', OLD_ORIGIN], silent, silent, targetBefore],
  C_after: [['203.0.113.193', 64507], ['203.0.113.33', 64502], ['198.51.100.1', OLD_ORIGIN], silent, silent, targetAfter],
  C_unreachable: [['203.0.113.193', 64507], ['203.0.113.33', 64502], ['198.51.100.1', OLD_ORIGIN], silent, silent, silent],
};

/* ---------- samples ---------- */

interface ScenarioSample extends Omit<SampleInput, 'pathId'> {
  key: string;
  pathKey: string;
  hops: Hop[];
}

const samples: ScenarioSample[] = [];
function addSample(src: keyof typeof SRC, scheduled: number, mode: SampleInput['mode'], pathKey: string, opts: { loss?: number; rtt?: number } = {}) {
  const spec = PATHS[pathKey]!;
  const reached = pathKey !== 'C_unreachable';
  const loss = opts.loss ?? 0;
  const rtt = opts.rtt ?? 10;
  const h = hops(spec, loss, rtt);
  const final = h[h.length - 1]!;
  const t = iso(scheduled);
  samples.push({
    key: `${src}@${t}`,
    measurementId: `scn-${t}`,
    sourceId: SRC[src],
    targetId: TARGET_ID,
    regionId: REGION_A,
    mode,
    scheduledAt: t,
    measuredAt: iso(scheduled + 30_000),
    status: 'ok',
    pathKey,
    hops: h,
    resolvedAddress: TADDR,
    reached,
    lossPct: reached ? (final.lossPct ?? 0) : 100,
    rttAvgMs: reached ? final.rttAvgMs : null,
    rttWorstMs: reached ? final.rttWorstMs : null,
    probe: { asn: PROBE_ASN[src], city: METRO[src], country: 'ZZ', network: `Example network ${src}` },
    rawKey: null,
  });
}

// Baseline: hourly for 48 hours before window watch begins (16:00 on the window day).
const BASE_START = at('2027-01-07T16:00:00Z');
const WATCH_START = at('2027-01-09T16:00:00Z');
const END = at('2027-01-09T18:00:00Z');
for (let t = BASE_START, i = 0; t < WATCH_START; t += 60 * MIN, i++) {
  const rtt = 10 + (i % 5) * 0.2; // 10.0 .. 10.8 ms
  addSample('A', t, 'baseline', 'A_before', { rtt });
  addSample('B', t, 'baseline', i % 2 === 0 ? 'B1_before' : 'B2_before', { rtt }); // ECMP: two normal paths, 50% each
  addSample('C', t, 'baseline', 'C_before', { rtt });
}

// Window watch: every 2 minutes from 16:00 to 18:00.
for (let t = WATCH_START, i = 0; t <= END; t += 2 * MIN, i++) {
  const after = t > at(FLIP);
  const rtt = 10 + (i % 5) * 0.2;
  const s = iso(t);
  const aLossy = s === '2027-01-09T17:04:00Z' || s === '2027-01-09T17:06:00Z';
  addSample('A', t, 'window', after ? 'A_after' : 'A_before', aLossy ? { loss: 33.3, rtt: 11 } : { rtt });
  addSample('B', t, 'window', `${i % 2 === 0 ? 'B1' : 'B2'}_${after ? 'after' : 'before'}`, { rtt });
  addSample('C', t, 'window', s === '2027-01-09T17:40:00Z' ? 'C_unreachable' : after ? 'C_after' : 'C_before', { rtt });
}

/* ---------- BGP ---------- */

const bgpStates: BgpStateInput[] = [];
function addState(t: number) {
  const s = iso(t);
  const moas = s === FLIP;
  const after = t > at(FLIP);
  bgpStates.push({
    prefix: PREFIX,
    regionId: REGION_A,
    polledAt: s,
    origins: moas ? [{ asn: REGION_ASN, peerShare: 0.6 }, { asn: OLD_ORIGIN, peerShare: 0.4 }] : [{ asn: after ? REGION_ASN : OLD_ORIGIN, peerShare: 1 }],
    distinctPathCount: moas ? 20 : 12,
    peerCount: 40,
    collectorCount: 8,
    campaignAsnPresent: moas || after,
    campaignAsnsSeen: moas || after ? [REGION_ASN] : [],
    rawKey: null,
  });
}
for (let t = at('2027-01-09T10:00:00Z'); t < WATCH_START; t += 15 * MIN) addState(t);
for (let t = WATCH_START; t <= END; t += MIN) addState(t);

const bgpUpdates: BgpUpdateInput[] = [
  ['2027-01-09T17:02:58.000Z', 'rrc00', 64508, 'withdraw', []],
  ['2027-01-09T17:03:05.000Z', 'rrc00', 64508, 'announce', [64508, OLD_ORIGIN, REGION_ASN]],
  ['2027-01-09T17:03:12.000Z', 'rrc01', 64509, 'announce', [64509, 64502, OLD_ORIGIN, REGION_ASN]],
  ['2027-01-09T17:03:20.000Z', 'rrc01', 64510, 'announce', [64510, OLD_ORIGIN, REGION_ASN]],
  ['2027-01-09T17:03:41.000Z', 'rrc03', 64502, 'announce', [64502, OLD_ORIGIN, REGION_ASN]],
  ['2027-01-09T17:04:02.000Z', 'rrc03', 64503, 'announce', [64503, OLD_ORIGIN, REGION_ASN]],
].map(([observedAt, collector, peerAsn, kind, asPath], i) => ({
  messageKey: `scn:${i}:${PREFIX}:${kind}`,
  observedAt: observedAt as string,
  collector: collector as string,
  peerAsn: peerAsn as number,
  peerAddress: null,
  prefix: PREFIX,
  kind: kind as 'announce' | 'withdraw',
  asPath: asPath as number[],
  regionId: REGION_A,
}));

/* ---------- expected ---------- */

interface ExpectedEvent {
  type: EventType;
  severity: string;
  regionId: string;
  sourceId: string | null;
  targetId: string | null;
  prefix: string | null;
  occurredAt: string;
  /** Sample key for data-plane events. */
  sampleKey: string | null;
}

const ev = (type: EventType, occurredAt: string, src: keyof typeof SRC | null): ExpectedEvent => ({
  type,
  severity: EVENT_SEVERITY[type],
  regionId: REGION_A,
  sourceId: src ? SRC[src] : null,
  targetId: src ? TARGET_ID : null,
  prefix: src ? null : PREFIX,
  occurredAt,
  sampleKey: src ? `${src}@${iso(at(occurredAt) - 30_000)}` : null,
});

const expectedEvents: ExpectedEvent[] = [
  ev('ORIGIN_CHANGE', FLIP, null),
  ev('MOAS', FLIP, null),
  ev('AS_PATH_SHIFT', '2027-01-09T17:04:30Z', 'A'),
  ev('LOSS', '2027-01-09T17:04:30Z', 'A'),
  ev('AS_PATH_SHIFT', '2027-01-09T17:04:30Z', 'B'),
  ev('AS_PATH_SHIFT', '2027-01-09T17:04:30Z', 'C'),
  ev('AS_PATH_SHIFT', '2027-01-09T17:06:30Z', 'B'),
  ev('UNREACHABLE', '2027-01-09T17:40:30Z', 'C'),
];

const region = { id: REGION_A, name: 'Region A', asn: REGION_ASN };
const window = { start: '2027-01-09T17:00:00Z', end: '2027-01-09T19:00:00Z' };
const expectedIncidents: IncidentSummary[] = [
  {
    incidentId: 'expected-1',
    campaignId: CAMPAIGN,
    region,
    window,
    openedAt: FLIP,
    closedAt: '2027-01-09T17:16:30Z',
    durationMinutes: 13.5,
    anchorEventId: 'expected-1-anchor',
    prefixes: [PREFIX],
    originsBefore: [OLD_ORIGIN],
    originsAfter: [REGION_ASN],
    campaignAsnFirstSeenAt: FLIP,
    visibility: { peerShareBefore: 0, peerShareAfter: 1 },
    sourcesAffected: [
      { sourceId: SRC.A, metro: METRO.A, eventTypes: ['AS_PATH_SHIFT', 'LOSS'], peakLossPct: 33.3, durationMinutes: 4 },
      { sourceId: SRC.B, metro: METRO.B, eventTypes: ['AS_PATH_SHIFT'], peakLossPct: 0, durationMinutes: 0 },
      { sourceId: SRC.C, metro: METRO.C, eventTypes: ['AS_PATH_SHIFT'], peakLossPct: 0, durationMinutes: 0 },
    ],
    peakLossPct: 33.3,
    eventCounts: { ORIGIN_CHANGE: 1, MOAS: 1, AS_PATH_SHIFT: 4, LOSS: 1 },
    impactObserved: true,
  },
  {
    incidentId: 'expected-2',
    campaignId: CAMPAIGN,
    region,
    window,
    openedAt: '2027-01-09T17:40:30Z',
    closedAt: '2027-01-09T17:50:30Z',
    durationMinutes: 10,
    anchorEventId: 'expected-2-anchor',
    prefixes: [PREFIX],
    originsBefore: [REGION_ASN],
    originsAfter: [REGION_ASN],
    campaignAsnFirstSeenAt: FLIP,
    visibility: { peerShareBefore: 1, peerShareAfter: 1 },
    sourcesAffected: [{ sourceId: SRC.C, metro: METRO.C, eventTypes: ['UNREACHABLE'], peakLossPct: 100, durationMinutes: 2 }],
    peakLossPct: 100,
    eventCounts: { UNREACHABLE: 1 },
    impactObserved: true,
  },
];

/* ---------- write ---------- */

async function main() {
  const paths: Record<string, { hops: Hop[]; ipHash: string; asHash: string | null }> = {};
  for (const s of samples) {
    if (!paths[s.pathKey]) paths[s.pathKey] = { hops: s.hops, ipHash: await ipHash(s.hops), asHash: await asHash(s.hops) };
  }
  const baselineSet = (keys: string[]) => keys.map((k) => paths[k]!.asHash);

  const scenario = {
    synthetic: true,
    description:
      'One region, three sources, one target. 48 hours of hourly baseline, then window watch every 2 minutes. ' +
      'At 17:03 the region ASN appears as origin (MOAS for one poll). Every source then moves to a new AS path because the ' +
      'target hop origin changes; source A also changes transit and sees 33.3% loss for two samples. Source B uses two ' +
      'normal ECMP paths throughout. Every path has two silent hops before the target. Source C cannot reach the target once at 17:40.',
    seed,
    targetId: TARGET_ID,
    /** Origin of each hop address over time, for the detector's OriginLookup in replay. */
    originLookup: [
      { prefix: '203.0.113.0/27', origin: 64501, from: null, to: null },
      { prefix: '203.0.113.32/27', origin: 64502, from: null, to: null },
      { prefix: '203.0.113.64/27', origin: 64503, from: null, to: null },
      { prefix: '203.0.113.128/27', origin: 64504, from: null, to: null },
      { prefix: '203.0.113.160/27', origin: 64506, from: null, to: null },
      { prefix: '203.0.113.192/27', origin: 64507, from: null, to: null },
      { prefix: '198.51.100.0/24', origin: OLD_ORIGIN, from: null, to: null },
      { prefix: PREFIX, origin: OLD_ORIGIN, from: null, to: FLIP },
      { prefix: PREFIX, origin: REGION_ASN, from: FLIP, to: null },
    ],
    watchedPrefixes: [{ prefix: PREFIX, parentRange: PREFIX, regionId: REGION_A, origin: 'published' }],
    paths,
    samples: samples.map(({ hops: _h, ...s }) => s),
    bgpStates,
    bgpUpdates,
  };

  const expectedEventsDoc = {
    synthetic: true,
    description: 'Events the detector must write for the scenario, ordered by occurredAt then type. Compare every field; ids are not compared.',
    baselines: [
      { sourceId: SRC.A, targetId: TARGET_ID, asHashes: baselineSet(['A_before']) },
      { sourceId: SRC.B, targetId: TARGET_ID, asHashes: baselineSet(['B1_before', 'B2_before']) },
      { sourceId: SRC.C, targetId: TARGET_ID, asHashes: baselineSet(['C_before']) },
    ],
    events: expectedEvents,
  };

  const expectedIncidentsDoc = {
    synthetic: true,
    description:
      'Incidents and their closing summaries (the narrator input). incidentId and anchorEventId are placeholders; compare ' +
      'every other field. anchorType names the event type the incident must be anchored on.',
    incidents: expectedIncidents.map((summary, i) => ({ anchorType: i === 0 ? 'ORIGIN_CHANGE' : 'UNREACHABLE', summary })),
  };

  mkdirSync(OUT, { recursive: true });
  const write = (name: string, value: unknown) => writeFileSync(join(OUT, name), JSON.stringify(value, null, 1) + '\n');
  write('scenario.json', scenario);
  write('expected-events.json', expectedEventsDoc);
  write('expected-incidents.json', expectedIncidentsDoc);
  console.log(`scenario: ${samples.length} samples, ${bgpStates.length} BGP states, ${bgpUpdates.length} updates, ${expectedEvents.length} events`);
}

await main();
