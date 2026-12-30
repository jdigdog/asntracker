import type { Baseline, BgpState, Hop, Path, Sample, Settings, SqlDatabase, SqlResult, SqlStatement, Target } from '@routemon/contracts';
import type { SampleRuleInput } from './rules/types';

/**
 * Builders for this module's tests. Synthetic values only: documentation addresses
 * (RFC 5737) and ASNs (RFC 5398). Not imported by production code.
 */

export const TEST_SETTINGS: Settings = {
  'cadence.baseline.mtr_minutes': 60,
  'cadence.window.mtr_minutes': 2,
  'cadence.window.margin_minutes': 60,
  'cadence.settle.mtr_minutes': 30,
  'cadence.settle.hours': 24,
  'bgp.poll.baseline_minutes': 15,
  'bgp.poll.window_minutes': 1,
  'bgp.poll.settle_minutes': 5,
  'bgp.watchlist.refresh_hours': 24,
  'detect.baseline.min_share': 0.05,
  'detect.loss.p95_plus_points': 2,
  'detect.latency.p95_plus_ratio': 0.2,
  'detect.incident.group_minutes': 5,
  'detect.incident.close_quiet_minutes': 10,
  'detect.active_rules': ['AS_PATH_SHIFT', 'IP_PATH_SHIFT', 'ORIGIN_CHANGE', 'MOAS', 'LOSS', 'LATENCY', 'UNREACHABLE'],
  'targets.learning_hours': 24,
  'budget.globalping.hourly_cap': 480,
  'ai.narrator.model': 'test-model',
  'ai.narrator.enabled': false,
  'ai.narrator.timeout_seconds': 30,
  'ai.narrator.max_tokens': 256,
  'ai.narrator.temperature': 0.2,
  'ai.narrator.attempts': 2,
  'ai.narrator.max_chars': 700,
  'ai.report.wait_hours': 24,
  'ai.report.check_days': 14,
  'api.max_range_hours': 168,
  'api.max_page_size': 500,
  'collect.fetch_delay_seconds': 60,
  'collect.max_fetch_attempts': 10,
  'access.admin_emails': [],
  'access.public_read': false,
  'admin.resolver.doh_url': null,
  'detect.loss.baseline_since': null,
  'detect.baseline.lookback_days': 14,
  'enrich.own_state_max_age_minutes': 360,
  'enrich.campaign_range_max_age_minutes': 5,
  'enrich.lookup.origins_per_5min': 200,
  'enrich.lookup.names_per_5min': 100,
  'detect.baseline.min_enriched_samples': 48,
  'api.asn_names.lookups_per_5min': 60,
  'bgp.origin_scan.asns_per_tick': 2,
  'bgp.origin_scan.max_prefixes_per_asn': 16,
  'bgp.stream.daily_runs_utc': ['04:00', '16:00'],
  'bgp.stream.daily_run_minutes': 60,
};

export const SOURCE = 'test:src:metro-a';
export const TARGET = 'test:target-a.example.net:tcp:3478';
export const REGION = 'test:zz-test-1';
export const TARGET_ADDRESS = '192.0.2.10';

export type HopSpec = [address: string | null, asn: number | null];

export function hops(spec: readonly HopSpec[], final: { lossPct?: number; rttMs?: number } = {}): Hop[] {
  return spec.map(([address, asn], i) => {
    const last = i === spec.length - 1;
    if (address === null) {
      return { ttl: i + 1, answered: false, address: null, hostname: null, asn: null, asnName: null, sent: 16, received: 0, lossPct: null, rttBestMs: null, rttAvgMs: null, rttWorstMs: null };
    }
    const rtt = last ? (final.rttMs ?? 10) : 1 + i;
    return {
      ttl: i + 1,
      answered: true,
      address,
      hostname: null,
      asn,
      asnName: null,
      sent: 16,
      received: 16,
      lossPct: last ? (final.lossPct ?? 0) : 0,
      rttBestMs: rtt,
      rttAvgMs: rtt,
      rttWorstMs: rtt,
    };
  });
}

let nextPathId = 1;
export function path(spec: readonly HopSpec[], overrides: Partial<Path> = {}): Path {
  const h = hops(spec);
  const ip = h.map((x) => x.address ?? '*').join('>');
  const as = [...new Set(h.flatMap((x) => (x.answered && x.asn !== null ? [x.asn] : [])))].join('>');
  return {
    id: nextPathId++,
    ipHash: `ip:${ip}`,
    asHash: as === '' ? null : `as:${as}`,
    hops: h,
    hopCount: h.length,
    firstSeenAt: '2027-01-01T00:00:00Z',
    enrichedAt: null,
    ...overrides,
  };
}

let nextSampleId = 1;
export function sample(overrides: Partial<Sample> = {}): Sample {
  return {
    id: nextSampleId++,
    measurementId: 'm-1',
    sourceId: SOURCE,
    targetId: TARGET,
    regionId: REGION,
    mode: 'baseline',
    scheduledAt: '2027-01-01T00:00:00Z',
    measuredAt: '2027-01-01T00:00:30Z',
    status: 'ok',
    pathId: null,
    resolvedAddress: TARGET_ADDRESS,
    reached: true,
    lossPct: 0,
    rttAvgMs: 10,
    rttWorstMs: 11,
    probe: { asn: 64501, city: 'Metro A', country: 'ZZ', network: 'Example network' },
    rawKey: null,
    ...overrides,
  };
}

export const offline = (overrides: Partial<Sample> = {}) =>
  sample({ status: 'probe_offline', reached: null, lossPct: null, rttAvgMs: null, rttWorstMs: null, ...overrides });
export const unreachedSample = (overrides: Partial<Sample> = {}) => sample({ reached: false, lossPct: 100, rttAvgMs: null, rttWorstMs: null, ...overrides });

export function baseline(overrides: Partial<Baseline> = {}): Baseline {
  return {
    sourceId: SOURCE,
    targetId: TARGET,
    epoch: 0,
    computedAt: '2027-01-01T00:00:00Z',
    frozen: false,
    asHashes: [],
    pathBasis: 'enriched',
    lossPct: { p50: 0, p95: 0 },
    rttMs: { p50: 10, p95: 10 },
    sampleCount: 48,
    ...overrides,
  };
}

export function target(overrides: Partial<Target> = {}): Target {
  return {
    id: TARGET,
    campaignId: 'test',
    regionId: REGION,
    host: 'target-a.example.net',
    probeType: 'mtr',
    protocol: 'TCP',
    port: 3478,
    enabled: true,
    state: 'active',
    label: null,
    notes: null,
    overrideReason: null,
    baselineEpoch: 0,
    stateChangedAt: '2027-01-01T00:00:00Z',
    createdAt: '2027-01-01T00:00:00Z',
    updatedAt: '2027-01-01T00:00:00Z',
    ...overrides,
  };
}

export function sampleInput(parts: Partial<SampleRuleInput> = {}): SampleRuleInput {
  return {
    kind: 'sample',
    sample: sample(),
    path: null,
    baseline: baseline(),
    target: target(),
    previousPath: null,
    previousSample: null,
    seenAsHashes: [],
    seenIpHashes: [],
    ...parts,
  };
}

let nextStateId = 1;
export function bgpState(origins: { asn: number; peerShare: number }[], overrides: Partial<BgpState> = {}): BgpState {
  return {
    id: nextStateId++,
    prefix: '192.0.2.0/24',
    regionId: REGION,
    polledAt: '2027-01-09T17:00:00Z',
    origins,
    distinctPathCount: 10,
    peerCount: 40,
    collectorCount: 8,
    campaignAsnPresent: false,
    campaignAsnsSeen: [],
    rawKey: null,
    ...overrides,
  };
}

/* ---------- D1 query counting ---------- */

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

/** Wraps a database so every executed statement is counted (a batch counts each statement). */
export function countingDb(db: SqlDatabase): SqlDatabase & { counter: { n: number } } {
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
