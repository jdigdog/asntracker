import type { FetchResult, Hop, ProbeIdentity, ProbeInfo, ProbeLimits, ProbeResult, SampleStatus } from '@routemon/contracts';

/*
 * Response shapes of the Globalping API (https://globalping.io/docs/api.globalping.io) and their
 * mapping to contract shapes. Only the fields the adapter reads are typed; everything else is
 * kept in the raw response, which the collector stores verbatim.
 */

export interface GpProbeLocation {
  continent?: string | null;
  region?: string | null;
  country?: string | null;
  state?: string | null;
  city?: string | null;
  asn?: number | null;
  network?: string | null;
}

export interface GpProbe extends GpProbeLocation {
  tags?: string[];
}

export interface GpProbeListEntry {
  version?: string;
  location?: GpProbeLocation;
  tags?: string[];
}

export interface GpStats {
  min?: number;
  avg?: number;
  max?: number;
  total?: number;
  rcv?: number;
  drop?: number;
  loss?: number;
}

export interface GpHop {
  resolvedAddress: string | null;
  resolvedHostname: string | null;
  asn?: number[];
  stats?: GpStats;
}

export interface GpProbeOutcome {
  status: string;
  rawOutput?: string;
  resolvedAddress?: string | null;
  resolvedHostname?: string | null;
  /** MTR results. */
  hops?: GpHop[];
  /** Ping results. */
  stats?: GpStats;
}

export interface GpMeasurement {
  id: string;
  type: string;
  status: string;
  createdAt?: string;
  updatedAt?: string;
  target?: string;
  results?: { probe: GpProbe; result: GpProbeOutcome }[];
}

export interface GpLimits {
  rateLimit?: { measurements?: { create?: { type?: string; limit?: number; remaining?: number; reset?: number } } };
  credits?: { remaining?: number };
}

/** ISO 8601 in UTC, without milliseconds when they are zero. */
export function isoSeconds(ms: number): string {
  return new Date(ms).toISOString().replace('.000Z', 'Z');
}

const nn = <T>(v: T | null | undefined): T | null => (v === undefined ? null : v);

export function probeIdentity(p: GpProbeLocation): ProbeIdentity {
  return { asn: nn(p.asn), city: nn(p.city), country: nn(p.country), network: nn(p.network) };
}

/** Globalping does not expose stable probe ids; id is always null. */
export function mapProbe(entry: GpProbeListEntry): ProbeInfo {
  const loc = entry.location ?? {};
  return {
    id: null,
    city: nn(loc.city),
    country: nn(loc.country),
    asn: nn(loc.asn),
    network: nn(loc.network),
    tags: [...(entry.tags ?? [])],
  };
}

export function mapLimits(body: GpLimits, nowMs: number): ProbeLimits {
  const create = body.rateLimit?.measurements?.create ?? {};
  const limit = Math.max(0, Math.floor(create.limit ?? 0));
  const remaining = Math.max(0, Math.floor(create.remaining ?? 0));
  const reset = create.reset;
  const credits = body.credits?.remaining;
  return {
    remaining,
    limitPerHour: limit,
    resetAt: typeof reset === 'number' && reset >= 0 ? isoSeconds(nowMs + reset * 1000) : null,
    // Each test over the hourly limit costs one credit; only authenticated responses carry them.
    creditsRemaining: typeof credits === 'number' && Number.isFinite(credits) ? Math.max(0, Math.floor(credits)) : null,
  };
}

/** Raw output patterns for a probe that could not resolve the target name. */
const UNRESOLVED = /(failed to resolve|could not resolve|name or service not known|nxdomain|no address associated|temporary failure in name resolution|unknown host)/i;

export function mapHop(hop: GpHop, index: number): Hop {
  const answered = hop.resolvedAddress !== null && hop.resolvedAddress !== undefined && hop.resolvedAddress !== '';
  const s = hop.stats ?? {};
  const address = answered ? hop.resolvedAddress! : null;
  const hostname = answered && hop.resolvedHostname && hop.resolvedHostname !== hop.resolvedAddress ? hop.resolvedHostname : null;
  return {
    ttl: index + 1,
    answered,
    address,
    hostname,
    asn: answered ? (hop.asn?.[0] ?? null) : null,
    asnName: null,
    sent: Math.max(0, Math.floor(s.total ?? 0)),
    received: Math.max(0, Math.floor(s.rcv ?? 0)),
    // Silent hops are an unresolved segment, never loss.
    lossPct: answered ? (s.loss ?? null) : null,
    rttBestMs: answered ? (s.min ?? null) : null,
    rttAvgMs: answered ? (s.avg ?? null) : null,
    rttWorstMs: answered ? (s.max ?? null) : null,
  };
}

function unusable(status: Exclude<SampleStatus, 'ok'>, probe: GpProbe, resolvedAddress: string | null): ProbeResult {
  return {
    sourceId: null,
    status,
    probe: probeIdentity(probe),
    resolvedAddress,
    reached: null,
    lossPct: null,
    rttAvgMs: null,
    rttWorstMs: null,
    hops: [],
  };
}

function mapMtr(probe: GpProbe, r: GpProbeOutcome, resolved: string): ProbeResult {
  const hops = (r.hops ?? []).map(mapHop);
  const last = hops[hops.length - 1];
  const reached = last !== undefined && last.answered && last.address === resolved;
  return {
    sourceId: null,
    status: 'ok',
    probe: probeIdentity(probe),
    resolvedAddress: resolved,
    reached,
    lossPct: reached ? (last.lossPct ?? 0) : 100,
    rttAvgMs: reached ? last.rttAvgMs : null,
    rttWorstMs: reached ? last.rttWorstMs : null,
    hops,
  };
}

function mapPing(probe: GpProbe, r: GpProbeOutcome, resolved: string): ProbeResult {
  const s = r.stats ?? {};
  const reached = (s.rcv ?? 0) > 0;
  return {
    sourceId: null,
    status: 'ok',
    probe: probeIdentity(probe),
    resolvedAddress: resolved,
    reached,
    lossPct: reached ? (s.loss ?? 0) : 100,
    rttAvgMs: reached ? (s.avg ?? null) : null,
    rttWorstMs: reached ? (s.max ?? null) : null,
    hops: [],
  };
}

/** Maps one probe's result. A result that is not complete is never reported as loss. */
export function mapProbeResult(type: string, probe: GpProbe, r: GpProbeOutcome): ProbeResult {
  const resolved = r.resolvedAddress ? r.resolvedAddress : null;
  switch (r.status) {
    case 'offline':
      return unusable('probe_offline', probe, null);
    case 'failed':
      return unusable(resolved === null || UNRESOLVED.test(r.rawOutput ?? '') ? 'unresolved_target' : 'failed', probe, resolved);
    case 'finished':
      if (resolved === null) return unusable('unresolved_target', probe, null);
      return type === 'ping' ? mapPing(probe, r, resolved) : mapMtr(probe, r, resolved);
    default:
      return unusable('failed', probe, resolved);
  }
}

export function mapMeasurement(body: GpMeasurement): FetchResult {
  if (body.status === 'in-progress') return { status: 'pending' };
  if (body.status !== 'finished') return { status: 'failed', raw: body, error: `measurement status ${String(body.status)}` };
  return { status: 'finished', raw: body, results: (body.results ?? []).map((x) => mapProbeResult(body.type, x.probe ?? {}, x.result ?? { status: 'failed' })) };
}
