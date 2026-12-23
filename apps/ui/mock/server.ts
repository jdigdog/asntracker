import {
  ROUTES,
  api,
  targetId as makeTargetId,
  isSettingKey,
  parseSetting,
  type AffectedSource,
  type AsnRole,
  type AuditAction,
  type BgpState,
  type CoverageGap,
  type Event,
  type EventType,
  type FieldSchema,
  type Hop,
  type Json,
  type ReportDraft,
  type ResourceDefinition,
  type Role,
  type RouteSpec,
  type Sample,
  type Target,
} from '@routemon/contracts';
import type { MockData } from './dataset';

/**
 * A mock of the JSON API, generated from the contracts route table: every route in ROUTES is
 * matched by its path template, its parameters are validated with the route's own schemas, and
 * admin routes require the admin role. Handlers answer from MockData (built from the fixture
 * scenarios) with the response shapes the route spec defines; a test parses every response with
 * the route's schema. Generic admin resource routes (get, create, update, delete, actions) follow
 * the same shape as the targets routes.
 */

export interface MockRequest {
  method: string;
  url: string;
  body?: unknown;
}
export interface MockResponse {
  status: number;
  body: unknown;
}
export interface MockServerOptions {
  role?: Role;
  user?: string;
  /** Added latency in ms (dev only). */
  delayMs?: number;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
const fail = (status: number, code: string, message: string) => new HttpError(status, code, message);

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const iso = (ms: number) => new Date(ms).toISOString();
const pairKey = (a: string, b: string) => `${a}|${b}`;

interface Compiled {
  route: RouteSpec;
  re: RegExp;
  names: string[];
}

const compiled: Compiled[] = ROUTES.map((route) => {
  const names: string[] = [];
  const re = new RegExp(
    '^' +
      route.path.replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace(/\{(\w+)\}/g, (_, n: string) => {
        names.push(n);
        return '([^/]+)';
      }) +
      '$',
  );
  return { route, re, names };
});

export interface MockServer {
  data: MockData;
  options: Required<Omit<MockServerOptions, 'delayMs'>> & { delayMs: number };
  handle(req: MockRequest): Promise<MockResponse>;
  /** Log of handled requests, for tests (method, path, query and JSON body). */
  requests: { method: string; path: string; query: Record<string, string>; body?: unknown }[];
}

export function createMockServer(data: MockData, opts: MockServerOptions = {}): MockServer {
  const options = { role: opts.role ?? 'admin', user: opts.user ?? (opts.role === 'viewer' ? 'viewer@example.net' : 'admin@example.net'), delayMs: opts.delayMs ?? 0 };
  const tests = new Map<string, { targetId: string; polls: number }>();
  let auditSeq = data.audit.reduce((m, a) => Math.max(m, a.id), 0);

  const setting = (key: string): number => {
    const v = data.settings.find((s) => s.key === key)?.value;
    if (typeof v !== 'number') throw new Error(`mock: setting ${key} missing`);
    return v;
  };

  const audit = (action: AuditAction, resource: string, resourceId: string | null, before: Json | null, after: Json | null, reason: string | null = null) => {
    data.audit.unshift({ id: ++auditSeq, at: data.now, user: options.user, role: options.role, action, resource, resourceId, before, after, reason });
  };

  const server: MockServer = {
    data,
    options,
    requests: [],
    async handle(req) {
      const url = new URL(req.url, 'http://mock.local');
      const query = Object.fromEntries(url.searchParams.entries());
      server.requests.push({ method: req.method.toUpperCase(), path: url.pathname, query, ...(req.body !== undefined ? { body: req.body } : {}) });
      if (options.delayMs) await new Promise((r) => setTimeout(r, options.delayMs));
      try {
        return dispatch(req.method.toLowerCase(), url.pathname, query, req.body);
      } catch (e) {
        if (e instanceof HttpError) return { status: e.status, body: { error: { code: e.code, message: e.message } } };
        return { status: 500, body: { error: { code: 'internal', message: (e as Error).message } } };
      }
    },
  };

  function dispatch(method: string, pathname: string, query: Record<string, string>, body: unknown): MockResponse {
    let pathMatched = false;
    for (const c of compiled) {
      const m = c.re.exec(pathname);
      if (!m) continue;
      pathMatched = true;
      if (c.route.method !== method) continue;
      // The generic list route must not shadow a reserved name with its own route.
      const params: Record<string, unknown> = {};
      c.names.forEach((n, i) => (params[n] = decodeURIComponent(m[i + 1]!)));
      for (const p of c.route.params) {
        const raw = p.in === 'path' ? params[p.name] : query[p.name];
        if (raw === undefined) {
          if (p.required) throw fail(400, 'bad_request', `missing parameter: ${p.name}`);
          continue;
        }
        const parsed = p.schema.safeParse(raw);
        if (!parsed.success) throw fail(400, 'bad_request', `invalid parameter: ${p.name}`);
        params[p.name] = parsed.data;
      }
      if (c.route.admin && options.role !== 'admin') throw fail(403, 'forbidden', 'admin role required');
      if (c.route.operationId === 'listResource' && !moduleNames().includes(String(params.resource))) throw fail(404, 'not_found', 'no such resource');
      const handler = handlers[c.route.operationId];
      if (!handler) throw fail(500, 'internal', `mock: no handler for ${c.route.operationId}`);
      const status = Number(Object.keys(c.route.responses).find((k) => Number(k) >= 200 && Number(k) < 300));
      return { status, body: handler(params, body, query) };
    }
    const generic = genericResource(method, pathname, body);
    if (generic) return generic;
    throw fail(pathMatched ? 405 : 404, pathMatched ? 'bad_request' : 'not_found', pathMatched ? 'method not allowed' : 'not found');
  }

  const moduleNames = () => data.modules.map((m) => m.name);

  /* ---------- reads ---------- */

  const campaignOr404 = (id: string) => {
    const c = data.campaigns.find((x) => x.id === id);
    if (!c) throw fail(404, 'not_found', 'no such campaign');
    return c;
  };
  const regionOr404 = (id: string) => {
    const r = data.regions.find((x) => x.id === id);
    if (!r) throw fail(404, 'not_found', 'no such region');
    return r;
  };
  const checkRange = (from: string, to: string) => {
    const a = Date.parse(from);
    const b = Date.parse(to);
    if (a > b) throw fail(400, 'bad_request', 'from must not be after to');
    const max = setting('api.max_range_hours');
    if (b - a > max * HOUR) throw fail(400, 'range_too_large', `range exceeds ${max} hours`);
    return { from: iso(a), to: iso(b) };
  };
  const asHashOf = (pathId: number | null) => (pathId === null ? null : (data.paths.find((p) => p.id === pathId)?.asHash ?? null));
  const pathById = (id: number) => data.paths.find((p) => p.id === id) ?? null;

  function mesh(campaignId: string, atParam: string | undefined): api.MeshResponse {
    const campaign = campaignOr404(campaignId);
    const at = atParam ? iso(Date.parse(atParam)) : iso(Date.parse(data.now));
    const atMs = Date.parse(at);
    const lookback = 2 * setting('cadence.baseline.mtr_minutes') * MINUTE;
    const shiftLookback = setting('api.max_range_hours') * HOUR;
    const regions = data.regions.filter((r) => r.campaignId === campaign.id);
    const regionAsnOf = new Map(regions.map((r) => [r.id, r.asn]));
    const targets = data.targets.filter((t) => t.campaignId === campaign.id && t.state !== 'retired');
    const allSources = data.sources.filter((s) => s.campaignId === campaign.id);
    const sources = allSources.filter((s) => s.fallbackFor === null);
    const primaryOf = new Map(allSources.map((s) => [s.id, s.fallbackFor ?? s.id]));
    const latest = new Map<string, Sample>();
    for (const s of data.samples) {
      if (s.mode === 'adhoc') continue;
      const t = Date.parse(s.measuredAt);
      if (t > atMs || t < atMs - lookback) continue;
      const key = pairKey(primaryOf.get(s.sourceId) ?? s.sourceId, s.targetId);
      const prev = latest.get(key);
      if (!prev || prev.measuredAt < s.measuredAt) latest.set(key, s);
    }
    const events = data.events.filter((e) => e.campaignId === campaign.id && Date.parse(e.occurredAt) <= atMs);
    const degraded = new Set<string>();
    const lastShift = new Map<string, Event>();
    for (const e of events) {
      if (!e.sourceId || !e.targetId) continue;
      const key = pairKey(primaryOf.get(e.sourceId) ?? e.sourceId, e.targetId);
      const t = Date.parse(e.occurredAt);
      if (e.type === 'AS_PATH_SHIFT' && t >= atMs - shiftLookback) {
        const prev = lastShift.get(key);
        if (!prev || prev.occurredAt <= e.occurredAt) lastShift.set(key, e);
      } else if ((e.type === 'LOSS' || e.type === 'LATENCY') && t >= atMs - lookback) {
        const s = latest.get(key);
        if (s && (e.occurredAt === s.measuredAt || (e.after?.kind === 'sample' && String(e.after.id) === String(s.id)))) degraded.add(key);
      }
    }
    const cells: api.MeshResponse['cells'] = [];
    for (const source of sources) {
      for (const target of targets) {
        const key = pairKey(source.id, target.id);
        const s = latest.get(key) ?? null;
        let state: api.MeshCellState = 'unchanged';
        const shift = lastShift.get(key);
        if (target.state === 'learning') state = 'learning';
        else if (!s || s.status !== 'ok') state = 'no_data';
        else if (s.reached === false) state = 'unreachable';
        else if (degraded.has(key)) state = 'degraded';
        else if (shift?.after?.kind === 'path' && s.pathId !== null) {
          const shifted = asHashOf(Number(shift.after.id));
          if (s.pathId === Number(shift.after.id) || (shifted !== null && asHashOf(s.pathId) === shifted)) state = 'path_shifted';
        }
        const onRegionAsn = regionAsnOnPath(s, regionAsnOf.get(target.regionId));
        cells.push({ sourceId: source.id, targetId: target.id, state, sampleId: s?.id ?? null, measuredAt: s?.measuredAt ?? null, lossPct: s?.lossPct ?? null, rttAvgMs: s?.rttAvgMs ?? null, onRegionAsn });
      }
    }
    return { campaignId: campaign.id, at, sources, targets, regions, cells };
  }

  /**
   * As the real API: whether the sample's AS path (ASNs of its answered hops) contains the
   * region ASN; null when the sample did not reach the target or no hop has a known ASN.
   */
  function regionAsnOnPath(s: Sample | null, regionAsn: number | undefined): boolean | null {
    if (!s || s.status !== 'ok' || s.reached !== true || s.pathId === null || regionAsn === undefined) return null;
    const path = pathById(s.pathId);
    const asns = (path?.hops ?? []).flatMap((h) => (h.answered && h.asn !== null ? [h.asn] : []));
    if (asns.length === 0) return null;
    return asns.includes(regionAsn);
  }

  /**
   * ASN directory, like the real listAsns: distinct ASNs in request order, a role from the
   * campaign's own data (first match wins), and a name. The mock's stand-in for the name lookup:
   * a hop's enriched name or a source's network name when the fixtures carry one, the region's
   * name for a region ASN, otherwise a made-up documentation name for even ASNs and null for odd
   * ones (the real lookup leaves some names null too).
   */
  function asnDirectory(campaignId: string, list: string): api.AsnListResponse {
    const campaign = data.campaigns.find((c) => c.id === campaignId);
    if (!campaign) throw fail(400, 'bad_request', 'no such campaign');
    const asns = [...new Set(list.split(',').map(Number))];
    const roleSets: [AsnRole, Set<number>][] = [
      ['region', new Set(data.regions.filter((r) => r.campaignId === campaign.id).map((r) => r.asn))],
      ['excluded_source', new Set(campaign.excludedSourceAsns)],
      ['probe_network', new Set(data.sources.filter((s) => s.campaignId === campaign.id).flatMap((s) => (s.asn === null ? [] : [s.asn])))],
    ];
    const names = new Map<number, string>();
    for (const p of data.paths) for (const h of p.hops) if (h.asn !== null && h.asnName && !names.has(h.asn)) names.set(h.asn, h.asnName);
    for (const s of data.sources) if (s.campaignId === campaign.id && s.asn !== null && s.networkName && !names.has(s.asn)) names.set(s.asn, s.networkName);
    for (const r of data.regions) if (r.campaignId === campaign.id && !names.has(r.asn)) names.set(r.asn, `${r.name.toUpperCase().replace(/[^A-Z0-9]+/g, '-')}-NET`);
    const nameOf = (asn: number) => names.get(asn) ?? (asn % 2 === 0 ? `EXAMPLE-NET-${asn}` : null);
    return { items: asns.map((asn) => ({ asn, name: nameOf(asn), role: roleSets.find(([, set]) => set.has(asn))?.[0] ?? 'other' })) };
  }

  /**
   * Campaign ASN announcements, like the real route: sightings derived from the dataset's BGP
   * states in poll order (a later poll of a prefix without the ASN marks it gone).
   */
  function asnAnnouncements(campaignId: string): api.AsnAnnouncementsResponse {
    const campaign = campaignOr404(campaignId);
    const regions = data.regions.filter((r) => r.campaignId === campaign.id && r.enabled);
    const wanted = new Set(regions.map((r) => r.asn));
    type Row = Omit<api.AsnAnnouncement['prefixes'][number], 'watched'> & { asn: number };
    const watched = new Set([...data.watchedPrefixes.filter((w) => w.campaignId === campaign.id).map((w) => w.prefix), ...campaign.publishedRanges.map((p) => p.prefix)]);
    const rows = new Map<string, Row>();
    const states = data.bgpStates.filter((s) => Date.parse(s.polledAt) <= Date.parse(data.now)).sort((a, b) => a.polledAt.localeCompare(b.polledAt) || a.id - b.id);
    for (const s of states) {
      const share = new Map(s.origins.map((o) => [o.asn, o.peerShare]));
      const seen = new Set(s.campaignAsnsSeen.filter((a) => wanted.has(a)));
      for (const asn of seen) {
        const key = `${asn}|${s.prefix}`;
        const prev = rows.get(key);
        const peerShare = share.get(asn) ?? null;
        rows.set(key, {
          asn, prefix: s.prefix, regionId: s.regionId, firstSeenAt: prev?.firstSeenAt ?? s.polledAt,
          liveSince: prev && prev.goneAt === null ? prev.liveSince : s.polledAt, lastSeenAt: s.polledAt,
          asOrigin: peerShare !== null, everAsOrigin: (prev?.everAsOrigin ?? false) || peerShare !== null, peerShare, goneAt: null,
        });
      }
      for (const r of rows.values()) if (r.prefix === s.prefix && !seen.has(r.asn) && r.goneAt === null) r.goneAt = s.polledAt;
    }
    const items: api.AsnAnnouncement[] = regions.map((g) => {
      const seen = [...rows.values()].filter((r) => r.asn === g.asn).map((r) => ({ ...r, watched: watched.has(r.prefix) }));
      const live = (r: (typeof seen)[number]) => r.goneAt === null && r.watched;
      const sorted = [...seen].sort((a, b) => Number(!live(a)) - Number(!live(b)) || b.lastSeenAt.localeCompare(a.lastSeenAt));
      return {
        asn: g.asn, regionId: g.id, regionName: g.name, window: { start: g.windowStart, end: g.windowEnd },
        status: seen.some(live) ? 'announcing' : seen.length > 0 ? 'withdrawn' : 'not_seen',
        firstSeenAt: seen.map((r) => r.firstSeenAt).sort()[0] ?? null,
        lastSeenAt: seen.map((r) => r.lastSeenAt).sort().at(-1) ?? null,
        prefixes: sorted.map(({ asn: _asn, ...rest }) => rest),
      };
    });
    const rank = { announcing: 0, withdrawn: 1, not_seen: 2 } as const;
    items.sort((a, b) => rank[a.status] - rank[b.status] || a.window.start.localeCompare(b.window.start) || a.asn - b.asn);
    const announcing = items.filter((i) => i.status === 'announcing');
    const firsts = announcing.flatMap((i) => i.prefixes.filter((p) => p.goneAt === null && p.watched).map((p) => p.liveSince)).sort();
    return { campaignId: campaign.id, at: data.now, announcingCount: announcing.length, latestFirstSeenAt: firsts.at(-1) ?? null, items, truncated: false };
  }

  function cadenceMinutes(mode: Sample['mode']) {
    if (mode === 'window') return setting('cadence.window.mtr_minutes');
    if (mode === 'settle') return setting('cadence.settle.mtr_minutes');
    return setting('cadence.baseline.mtr_minutes');
  }

  function laneGaps(key: string, lane: Sample[]): CoverageGap[] {
    const gaps: CoverageGap[] = [];
    let run: Sample | null = null;
    lane.forEach((s, i) => {
      const prev = i > 0 ? lane[i - 1]! : null;
      if (prev) {
        const allowed = 2.5 * Math.max(cadenceMinutes(prev.mode), cadenceMinutes(s.mode)) * MINUTE;
        if (Date.parse(s.measuredAt) - Date.parse(prev.measuredAt) > allowed) gaps.push({ id: `lane:${key}:${prev.measuredAt}`, feed: 'poll', startedAt: prev.measuredAt, endedAt: s.measuredAt, reason: 'no samples' });
      }
      if (s.status !== 'ok') run ??= s;
      else if (run) {
        gaps.push({ id: `lane:${key}:${run.measuredAt}`, feed: 'poll', startedAt: run.measuredAt, endedAt: s.measuredAt, reason: `no result: ${run.status}` });
        run = null;
      }
    });
    const open = run as Sample | null;
    if (open) gaps.push({ id: `lane:${key}:${open.measuredAt}`, feed: 'poll', startedAt: open.measuredAt, endedAt: null, reason: `no result: ${open.status}` });
    return gaps;
  }

  const badness = (s: Sample) => (s.status !== 'ok' ? -1 : s.reached === false ? 1000 : (s.lossPct ?? 0));

  function timeline(regionId: string, from: string, to: string, res: api.Resolution | undefined): api.TimelineResponse {
    const range = checkRange(from, to);
    const region = regionOr404(regionId);
    const long = Date.parse(range.to) - Date.parse(range.from) > 30 * 24 * HOUR;
    const resolution: api.Resolution = long ? '1h' : (res ?? 'raw');
    const bucketMs = ({ raw: 1, '5m': 5, '1h': 60 } as const)[resolution] * MINUTE;
    const inRange = (t: string) => Date.parse(t) >= Date.parse(range.from) && Date.parse(t) <= Date.parse(range.to);
    const lanes = new Map<string, Sample[]>();
    for (const s of data.samples) {
      if (s.regionId !== region.id || s.mode === 'adhoc' || !inRange(s.measuredAt)) continue;
      const key = pairKey(s.sourceId, s.targetId);
      lanes.set(key, [...(lanes.get(key) ?? []), s]);
    }
    const sourceLanes: api.TimelineResponse['sourceLanes'] = [];
    for (const [key, lane] of lanes) {
      lane.sort((a, b) => a.measuredAt.localeCompare(b.measuredAt));
      let points = lane;
      if (resolution !== 'raw') {
        points = [];
        let bucket = Number.NaN;
        for (const s of lane) {
          const b = Math.floor(Date.parse(s.measuredAt) / bucketMs);
          if (b !== bucket) {
            points.push(s);
            bucket = b;
          } else if (badness(s) >= badness(points[points.length - 1]!)) points[points.length - 1] = s;
        }
      }
      sourceLanes.push({
        sourceId: lane[0]!.sourceId,
        targetId: lane[0]!.targetId,
        points: points.map((s) => ({ t: s.measuredAt, sampleId: s.id, status: s.status, pathId: s.pathId, asHash: asHashOf(s.pathId), reached: s.reached, lossPct: s.lossPct, rttAvgMs: s.rttAvgMs })),
        gaps: laneGaps(key, lane),
      });
    }
    sourceLanes.sort((a, b) => a.sourceId.localeCompare(b.sourceId) || a.targetId.localeCompare(b.targetId));
    let states = data.bgpStates.filter((s) => s.regionId === region.id && inRange(s.polledAt));
    if (resolution !== 'raw') {
      const last = new Map<string, { bucket: number; sig: string }>();
      states = states.filter((s) => {
        const bucket = Math.floor(Date.parse(s.polledAt) / bucketMs);
        const sig = JSON.stringify([s.origins, s.campaignAsnPresent, s.distinctPathCount]);
        const prev = last.get(s.prefix);
        last.set(s.prefix, { bucket, sig });
        return !prev || prev.bucket !== bucket || prev.sig !== sig;
      });
    }
    const buckets = new Map<number, { announcements: number; withdrawals: number }>();
    const updateBucketMs = Math.max(bucketMs, MINUTE);
    for (const u of data.bgpUpdates) {
      if (u.regionId !== region.id || !inRange(u.observedAt)) continue;
      const b = Math.floor(Date.parse(u.observedAt) / updateBucketMs) * updateBucketMs;
      const e = buckets.get(b) ?? { announcements: 0, withdrawals: 0 };
      if (u.kind === 'announce') e.announcements++;
      else e.withdrawals++;
      buckets.set(b, e);
    }
    return {
      regionId: region.id,
      from: range.from,
      to: range.to,
      resolution,
      window: { start: region.windowStart, end: region.windowEnd },
      bgpLane: {
        states,
        updateBuckets: [...buckets].sort(([a], [b]) => a - b).map(([at, v]) => ({ at: iso(at), ...v })),
        gaps: data.coverageGaps.filter((g) => g.startedAt <= range.to && (g.endedAt === null || g.endedAt >= range.from)),
      },
      sourceLanes,
      events: data.events.filter((e) => e.regionId === region.id && inRange(e.occurredAt)),
      truncated: false,
    };
  }

  function asBlocks(hops: readonly Hop[]): api.AsBlock[] {
    const out: api.AsBlock[] = [];
    for (const h of [...hops].sort((a, b) => a.ttl - b.ttl)) {
      if (!h.answered) continue;
      const last = out[out.length - 1];
      if (last && last.asn === h.asn) last.ttls.push(h.ttl);
      else out.push({ asn: h.asn, asnName: h.asnName, ttls: [h.ttl] });
    }
    return out;
  }

  function pathForRef(ref: Event['before']) {
    if (!ref) return null;
    if (ref.kind === 'path') return pathById(Number(ref.id));
    if (ref.kind === 'sample') {
      const s = data.samples.find((x) => x.id === Number(ref.id));
      return s?.pathId != null ? pathById(s.pathId) : null;
    }
    return null;
  }

  function report(regionId: string): api.ReportResponse {
    const region = regionOr404(regionId);
    const start = Date.parse(region.windowStart) - setting('cadence.window.margin_minutes') * MINUTE;
    const end = Date.parse(region.windowEnd) + setting('cadence.settle.hours') * HOUR;
    const prefixes = new Map<string, { flipAt: string | null; fullVisibilityAt: string | null }>();
    for (const w of data.watchedPrefixes) if (w.regionId === region.id) prefixes.set(w.prefix, { flipAt: null, fullVisibilityAt: null });
    const states: BgpState[] = data.bgpStates.filter((s) => s.regionId === region.id && Date.parse(s.polledAt) >= start && Date.parse(s.polledAt) <= end);
    for (const s of states) {
      const entry = prefixes.get(s.prefix) ?? { flipAt: null, fullVisibilityAt: null };
      prefixes.set(s.prefix, entry);
      if (!entry.flipAt && s.campaignAsnsSeen.includes(region.asn)) entry.flipAt = s.polledAt;
      const share = s.origins.filter((o) => o.asn === region.asn).reduce((sum, o) => sum + o.peerShare, 0);
      if (!entry.fullVisibilityAt && share >= 1) entry.fullVisibilityAt = s.polledAt;
    }
    const incidents = data.incidents.filter((i) => i.regionId === region.id && Date.parse(i.openedAt) >= start && Date.parse(i.openedAt) <= end).sort((a, b) => a.openedAt.localeCompare(b.openedAt));
    const impacted = new Map<string, AffectedSource>();
    for (const inc of incidents) {
      for (const a of inc.summary?.sourcesAffected ?? []) {
        const prev = impacted.get(a.sourceId);
        if (!prev) {
          impacted.set(a.sourceId, { ...a, eventTypes: [...a.eventTypes] });
          continue;
        }
        prev.eventTypes = [...new Set<EventType>([...prev.eventTypes, ...a.eventTypes])];
        prev.peakLossPct = Math.max(prev.peakLossPct ?? 0, a.peakLossPct ?? 0);
        prev.durationMinutes += a.durationMinutes;
      }
    }
    return {
      regionId: region.id,
      window: { start: region.windowStart, end: region.windowEnd },
      prefixes: [...prefixes].sort(([a], [b]) => a.localeCompare(b)).map(([prefix, v]) => ({ prefix, ...v })),
      impactedSources: [...impacted.values()],
      incidents,
      complete: Date.parse(data.now) >= end && incidents.every((i) => i.status === 'closed'),
    };
  }

  /**
   * The region's report draft. The real ai module writes it once the settle period ends; the
   * fixture scenarios stop inside their window, so the mock writes it on first read for any region
   * whose window the scenario has reached (window start at or before now), from the same facts as
   * the report. `complete` follows the real rule (settle over, every incident closed), so the
   * fixture draft is incomplete. Regions whose window is still ahead answer 404, as the real API
   * does before the draft exists.
   */
  function draftOr404(regionId: string): ReportDraft {
    const region = regionOr404(regionId);
    const stored = data.reportDrafts[region.id];
    if (stored) return stored;
    if (Date.parse(region.windowStart) > Date.parse(data.now)) throw fail(404, 'not_found', 'no report draft yet');
    const rep = report(region.id);
    const asn = `AS${region.asn}`;
    const flipped = rep.prefixes.filter((p) => p.flipAt);
    const timeline: ReportDraft['sections']['timeline'] = [
      { at: region.windowStart, text: `Window opened for ${region.name}.` },
      ...rep.prefixes.flatMap((p) => [
        ...(p.flipAt ? [{ at: p.flipAt, text: `${asn} first seen in the AS_PATH for ${p.prefix}.` }] : []),
        ...(p.fullVisibilityAt ? [{ at: p.fullVisibilityAt, text: `Every observing peer saw ${asn} as origin for ${p.prefix}.` }] : []),
      ]),
      ...rep.incidents.flatMap((i) => [
        { at: i.openedAt, text: `Incident ${i.id} opened.` },
        ...(i.closedAt ? [{ at: i.closedAt, text: `Incident ${i.id} closed.` }] : []),
      ]),
      { at: region.windowEnd, text: `Window closed for ${region.name}.` },
    ].sort((a, b) => a.at.localeCompare(b.at));
    const openQuestions = [
      ...rep.prefixes.filter((p) => !p.flipAt).map((p) => `${p.prefix}: ${asn} not yet seen in any AS_PATH.`),
      ...rep.prefixes.filter((p) => p.flipAt && !p.fullVisibilityAt).map((p) => `${p.prefix}: full visibility of ${asn} as origin not reached.`),
      ...rep.incidents.filter((i) => i.status !== 'closed').map((i) => `Incident ${i.id} is still open.`),
    ];
    const summary = `${flipped.length} of ${rep.prefixes.length} prefixes of ${region.name} moved to ${asn}. ${rep.impactedSources.length} source${rep.impactedSources.length === 1 ? '' : 's'} saw an event; ${rep.incidents.length} incident${rep.incidents.length === 1 ? '' : 's'} opened. (Mock draft.)`;
    const sections: ReportDraft['sections'] = { summary, timeline, impactBySource: rep.impactedSources, openQuestions };
    const draft: ReportDraft = {
      kind: 'report',
      version: 1,
      status: 'draft',
      approvedBy: null,
      approvedAt: null,
      regionId: region.id,
      campaignId: region.campaignId,
      windowEnd: region.windowEnd,
      generatedAt: data.now,
      templateVersion: 'mock-report-v1',
      complete: rep.complete,
      input: { regionId: region.id, prefixes: rep.prefixes.length, incidents: rep.incidents.map((i) => i.id) },
      sections,
      markdown: draftMarkdown(region.name, sections),
    };
    data.reportDrafts[region.id] = draft;
    return draft;
  }

  /** As the real module: approver from the caller, audited; approving twice is a no-op. */
  function approveDraft(regionId: string): api.ReportDraftResponse {
    const before = draftOr404(regionId);
    if (before.status === 'approved') return { draft: before };
    const draft: ReportDraft = { ...before, status: 'approved', approvedBy: options.user, approvedAt: data.now };
    data.reportDrafts[before.regionId] = draft;
    audit('update', 'report-drafts', before.regionId, { status: before.status }, { status: draft.status, approvedBy: draft.approvedBy, approvedAt: draft.approvedAt });
    return { draft };
  }

  /** Cursor pagination over an in-memory list: the cursor is the offset. */
  function page<T>(items: T[], cursor: unknown, limit: unknown): { items: T[]; nextCursor: string | null } {
    const start = typeof cursor === 'string' ? Number(cursor) || 0 : 0;
    const size = Math.min(typeof limit === 'number' ? limit : 100, setting('api.max_page_size'));
    const slice = items.slice(start, start + size);
    return { items: slice, nextCursor: start + size < items.length ? String(start + size) : null };
  }

  /* ---------- admin ---------- */

  /** Parses one filter value by field type, as the real listRows does (400 when invalid). */
  function filterValue(f: FieldSchema, raw: string): Json {
    if (raw === 'null' && !f.required) return null;
    if (f.type === 'boolean') {
      if (raw === 'true' || raw === 'false') return raw === 'true';
    } else if (f.type === 'integer' || f.type === 'number') {
      const n = Number(raw);
      if (raw.trim() !== '' && !Number.isNaN(n) && (f.type === 'number' || Number.isInteger(n))) return n;
    } else if (f.type === 'enum') {
      if (!f.options?.length || f.options.includes(raw)) return raw;
    } else if (f.type !== 'json') return raw;
    throw fail(400, 'bad_request', `invalid query parameter: ${f.name}`);
  }

  /**
   * Generic list, like the real listRows: every query parameter naming a filterable field is an
   * exact-match filter (others are ignored); rows sorted by the definition's sort.
   */
  function listRows(def: ResourceDefinition, rows: Record<string, Json>[], query: Record<string, string>, p: Record<string, unknown>) {
    const filter: [string, Json][] = [];
    for (const f of def.fields) if (f.filterable && query[f.name] !== undefined) filter.push([f.name, filterValue(f, query[f.name]!)]);
    const dir = def.sort.direction === 'asc' ? 1 : -1;
    const items = rows
      .filter((r) => filter.every(([k, v]) => (r[k] ?? null) === v))
      .sort((a, b) => String(a[def.sort.field] ?? '').localeCompare(String(b[def.sort.field] ?? ''), undefined, { numeric: true }) * dir);
    return page(items, p.cursor, p.limit);
  }
  const moduleOr404 = (name: string) => {
    const def = data.modules.find((m) => m.name === name);
    if (!def) throw fail(404, 'not_found', 'no such resource');
    return def;
  };
  const rowsOf = (name: string) => (name === 'targets' ? (data.targets as unknown as Record<string, Json>[]) : (data.resources[name] ??= []));

  const targetOr404 = (id: string) => {
    const t = data.targets.find((x) => x.id === id);
    if (!t) throw fail(404, 'not_found', 'no such target');
    return t;
  };

  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
  const toInt = (ip: string) => ip.split('.').reduce((n, o) => n * 256 + Number(o), 0);
  function inPublishedRanges(campaignId: string, host: string): boolean {
    if (!ipv4.test(host)) return true; // the mock resolves hostnames inside the published ranges
    const c = data.campaigns.find((x) => x.id === campaignId);
    return (c?.publishedRanges ?? []).some((r) => {
      const [net, bits] = r.prefix.split('/');
      if (!net || !ipv4.test(net)) return false;
      const mask = Number(bits) === 0 ? 0 : (~0 << (32 - Number(bits))) >>> 0;
      return ((toInt(host) & mask) >>> 0) === ((toInt(net) & mask) >>> 0);
    });
  }

  function checkPort(protocol: Target['protocol'], port: number | null) {
    if (protocol === 'ICMP' && port !== null) throw fail(422, 'validation_failed', 'port: must be empty for ICMP');
    if (protocol !== 'ICMP' && port === null) throw fail(422, 'validation_failed', `port: required for ${protocol}`);
  }

  function overrideOf(b: Record<string, unknown>): string | null {
    const nested = (b.override as { reason?: unknown } | undefined)?.reason;
    const flat = b.overrideReason;
    const r = typeof nested === 'string' ? nested : typeof flat === 'string' ? flat : null;
    return r && r.trim().length >= 3 ? r.trim() : null;
  }

  function createTarget(body: unknown): Target {
    const parsed = api.TargetCreateRequest.extend({ overrideReason: api.Override.shape.reason.nullable().optional() }).safeParse(body);
    if (!parsed.success) throw fail(422, 'validation_failed', parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
    const b = parsed.data;
    const region = data.regions.find((r) => r.id === b.regionId);
    if (!region) throw fail(422, 'validation_failed', 'regionId: no such region');
    const campaign = data.campaigns.find((c) => c.id === region.campaignId)!;
    // As the real prepareCreate: protocol and probe type default from the campaign, port from
    // the campaign unless ICMP; a port must be given for TCP and UDP and left empty for ICMP.
    const protocol = b.protocol ?? campaign.defaultProbe.protocol;
    const port = b.port !== undefined ? b.port : protocol === 'ICMP' ? null : campaign.defaultProbe.port;
    checkPort(protocol, port);
    const host = b.host.trim().toLowerCase();
    const given = overrideOf(b as Record<string, unknown>);
    if (!inPublishedRanges(campaign.id, host) && !given) throw fail(422, 'validation_failed', 'host: address outside published ranges; set override with a reason');
    // Like the real API, the reason is stored only when it was needed.
    const reason = inPublishedRanges(campaign.id, host) ? null : given;
    const id = makeTargetId(campaign.id, host, protocol, port);
    if (data.targets.some((t) => t.id === id)) throw fail(409, 'conflict', 'target exists');
    const t: Target = {
      id,
      campaignId: campaign.id,
      regionId: region.id,
      host,
      probeType: b.probeType ?? campaign.defaultProbe.type,
      protocol,
      port,
      enabled: b.enabled ?? true,
      state: 'learning',
      label: b.label ?? null,
      notes: b.notes ?? null,
      overrideReason: reason,
      baselineEpoch: 0,
      stateChangedAt: data.now,
      createdAt: data.now,
      updatedAt: data.now,
    };
    data.targets.push(t);
    audit('create', 'targets', t.id, null, t as unknown as Json, reason);
    return t;
  }

  function updateTarget(id: string, body: unknown): Target {
    const before = targetOr404(id);
    const parsed = api.TargetUpdateRequest.extend({ overrideReason: api.Override.shape.reason.nullable().optional() }).safeParse(body);
    if (!parsed.success) throw fail(422, 'validation_failed', parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
    const b = parsed.data;
    const reason = overrideOf(b as Record<string, unknown>) ?? before.overrideReason;
    const host = b.host?.toLowerCase() ?? before.host;
    if (!inPublishedRanges(before.campaignId, host) && !reason) throw fail(422, 'validation_failed', 'host: address outside published ranges; set override with a reason');
    const probeChanged = host !== before.host || (b.protocol !== undefined && b.protocol !== before.protocol) || (b.port !== undefined && b.port !== before.port);
    const after: Target = {
      ...before,
      host,
      ...(b.regionId !== undefined ? { regionId: b.regionId } : {}),
      ...(b.probeType !== undefined ? { probeType: b.probeType } : {}),
      ...(b.protocol !== undefined ? { protocol: b.protocol } : {}),
      ...(b.port !== undefined ? { port: b.port } : {}),
      ...(b.enabled !== undefined ? { enabled: b.enabled } : {}),
      ...(b.label !== undefined ? { label: b.label } : {}),
      ...(b.notes !== undefined ? { notes: b.notes } : {}),
      overrideReason: reason,
      baselineEpoch: probeChanged ? before.baselineEpoch + 1 : before.baselineEpoch,
      state: probeChanged ? 'learning' : before.state,
      stateChangedAt: probeChanged ? data.now : before.stateChangedAt,
      updatedAt: data.now,
    };
    data.targets[data.targets.indexOf(before)] = after;
    audit('update', 'targets', id, before as unknown as Json, after as unknown as Json, overrideOf(b as Record<string, unknown>));
    return after;
  }

  function deleteTarget(id: string): api.DeleteResponse {
    const before = targetOr404(id);
    const referenced = data.samples.some((s) => s.targetId === id);
    if (referenced) {
      const after: Target = { ...before, state: 'retired', stateChangedAt: data.now, updatedAt: data.now };
      data.targets[data.targets.indexOf(before)] = after;
      audit('retire', 'targets', id, before as unknown as Json, after as unknown as Json);
      return { outcome: 'retired' };
    }
    data.targets.splice(data.targets.indexOf(before), 1);
    audit('delete', 'targets', id, before as unknown as Json, null);
    return { outcome: 'deleted' };
  }

  function testTarget(id: string): api.TestAcceptedResponse {
    targetOr404(id);
    const requestId = `req-${String(tests.size + 1).padStart(4, '0')}`;
    tests.set(requestId, { targetId: id, polls: 0 });
    audit('test', 'targets', id, null, { requestId });
    return { requestId };
  }

  function testResult(id: string, requestId: string): api.TestResultResponse {
    const t = tests.get(requestId);
    if (!t || t.targetId !== id) throw fail(404, 'not_found', 'no such test');
    t.polls++;
    if (t.polls < 2) return { requestId, status: 'pending', samples: [] };
    const recent = data.samples.filter((s) => s.targetId === id && s.status === 'ok');
    const bySource = new Map<string, Sample>();
    for (const s of recent) bySource.set(s.sourceId, s);
    const samples = [...bySource.values()].slice(0, 3).map((s, i) => ({ ...s, id: 900000 + i, mode: 'adhoc' as const, measurementId: `adhoc-${requestId}`, scheduledAt: data.now, measuredAt: data.now }));
    return { requestId, status: samples.length ? 'finished' : 'failed', samples };
  }

  const handlers: Record<string, (p: Record<string, unknown>, body: unknown, query: Record<string, string>) => unknown> = {
    getHealth: () => ({ status: 'ok', environment: 'mock', contractsVersion: 'mock', at: data.now }),
    getMe: () => ({ user: options.user, role: options.role }),
    listCampaigns: () => ({ items: data.campaigns }),
    getCampaign: (p) => {
      const campaign = campaignOr404(String(p.campaignId));
      return { campaign, regions: data.regions.filter((r) => r.campaignId === campaign.id) };
    },
    listAsns: (p) => asnDirectory(String(p.campaignId), String(p.asns)),
    getAsnAnnouncements: (p) => asnAnnouncements(String(p.campaignId)),
    getMesh: (p) => mesh(String(p.campaignId), p.at as string | undefined),
    getRegionTimeline: (p) => timeline(String(p.regionId), String(p.from), String(p.to), p.resolution as api.Resolution | undefined),
    getSamplePath: (p) => {
      const sample = data.samples.find((s) => s.id === p.sampleId);
      if (!sample) throw fail(404, 'not_found', 'no such sample');
      return { sample, path: sample.pathId === null ? null : pathById(sample.pathId) };
    },
    getEventPaths: (p) => {
      const event = data.events.find((e) => e.id === p.eventId);
      if (!event) throw fail(404, 'not_found', 'no such event');
      const before = pathForRef(event.before);
      const after = pathForRef(event.after);
      const blocksBefore = before ? asBlocks(before.hops) : [];
      const blocksAfter = after ? asBlocks(after.hops) : [];
      const asns = (b: api.AsBlock[]) => new Set(b.flatMap((x) => (x.asn === null ? [] : [x.asn])));
      const a = asns(blocksBefore);
      const b = asns(blocksAfter);
      return { event, before, after, diff: { blocksBefore, blocksAfter, addedAsns: [...b].filter((x) => !a.has(x)), removedAsns: [...a].filter((x) => !b.has(x)) } };
    },
    getAsPaths: (p) => {
      const range = checkRange(String(p.from), String(p.to));
      const prefix = String(p.prefix);
      const counts = new Map<string, number>();
      for (const u of data.bgpUpdates) {
        if (u.prefix !== prefix || u.kind !== 'announce') continue;
        const t = Date.parse(u.observedAt);
        if (t < Date.parse(range.from) || t > Date.parse(range.to)) continue;
        const k = JSON.stringify(u.asPath);
        counts.set(k, (counts.get(k) ?? 0) + 1);
      }
      const nodes = new Map<string, number>();
      const links = new Map<string, { source: string; target: string; value: number }>();
      for (const [k, count] of counts) {
        const path = JSON.parse(k) as number[];
        const collapsed = path.filter((asn, i) => i === 0 || path[i - 1] !== asn);
        const ids = collapsed.map((asn, i) => {
          nodes.set(`${i}:${asn}`, asn);
          return `${i}:${asn}`;
        });
        for (let i = 0; i + 1 < ids.length; i++) {
          const key = `${ids[i]}>${ids[i + 1]}`;
          const link = links.get(key) ?? { source: ids[i]!, target: ids[i + 1]!, value: 0 };
          link.value += count;
          links.set(key, link);
        }
      }
      return { prefix, ...range, nodes: [...nodes].map(([id, asn]) => ({ id, asn })), links: [...links.values()] };
    },
    listIncidents: (p) => {
      const items = data.incidents
        .filter((i) => (p.campaignId === undefined || i.campaignId === p.campaignId) && (p.regionId === undefined || i.regionId === p.regionId) && (p.status === undefined || i.status === p.status))
        .filter((i) => (p.from === undefined || Date.parse(i.openedAt) >= Date.parse(String(p.from))) && (p.to === undefined || Date.parse(i.openedAt) <= Date.parse(String(p.to))))
        .sort((a, b) => b.openedAt.localeCompare(a.openedAt));
      return page(items, p.cursor, p.limit);
    },
    getIncident: (p) => {
      const incident = data.incidents.find((i) => i.id === p.incidentId);
      if (!incident) throw fail(404, 'not_found', 'no such incident');
      return { incident, events: data.events.filter((e) => e.incidentId === incident.id) };
    },
    getRegionReport: (p) => report(String(p.regionId)),
    getRegionReportDraft: (p) => ({ draft: draftOr404(String(p.regionId)) }),
    approveReportDraft: (p) => approveDraft(String(p.regionId)),
    listAdminModules: () => ({ modules: data.modules }),
    // The real API serves targets through the generic list, so the same filters apply.
    listTargets: (p, _body, query) => listRows(moduleOr404('targets'), rowsOf('targets'), query, p),
    createTarget: (_p, body) => createTarget(body),
    getTarget: (p) => targetOr404(String(p.targetId)),
    updateTarget: (p, body) => updateTarget(String(p.targetId), body),
    deleteTarget: (p) => deleteTarget(String(p.targetId)),
    testTarget: (p) => testTarget(String(p.targetId)),
    getTargetTest: (p) => testResult(String(p.targetId), String(p.requestId)),
    listAuditLog: (p) => {
      const items = data.audit.filter(
        (a) =>
          (p.user === undefined || a.user === p.user) &&
          (p.resource === undefined || a.resource === p.resource) &&
          (p.from === undefined || Date.parse(a.at) >= Date.parse(String(p.from))) &&
          (p.to === undefined || Date.parse(a.at) <= Date.parse(String(p.to))),
      );
      // As the real API: the repository has no action filter, so action is applied to the page
      // after paging. A page can come back empty, or short, with a cursor to more.
      const pg = page(items, p.cursor, p.limit);
      return p.action === undefined ? pg : { ...pg, items: pg.items.filter((a) => a.action === p.action) };
    },
    listSettings: () => ({ items: data.settings }),
    putSetting: (p, body) => {
      const key = String(p.key);
      if (!isSettingKey(key)) throw fail(422, 'validation_failed', `${key}: unknown setting`);
      const value = (body as { value?: unknown } | null)?.value;
      try {
        parseSetting(key, value);
      } catch {
        throw fail(422, 'validation_failed', `${key}: invalid value`);
      }
      const before = data.settings.find((s) => s.key === key) ?? null;
      const after = { key, value: value as Json, updatedAt: data.now, updatedBy: options.user };
      data.settings = [...data.settings.filter((s) => s.key !== key), after].sort((a, b) => a.key.localeCompare(b.key));
      audit('settings', 'settings', key, (before?.value ?? null) as Json, after.value);
      return after;
    },
    exportConfig: () => ({
      version: 1,
      exportedAt: data.now,
      resources: { targets: data.targets.map((t) => ({ ...t }) as unknown as Record<string, Json>), ...data.resources },
      settings: data.settings,
    }),
    importConfig: (_p, body) => {
      const doc = api.ConfigDocument.safeParse(body);
      if (!doc.success) throw fail(422, 'validation_failed', 'invalid config document');
      audit('import', 'config', null, null, { resources: Object.keys(doc.data.resources) });
      return { imported: Object.fromEntries(Object.entries(doc.data.resources).map(([k, v]) => [k, v.length])), settings: doc.data.settings.length };
    },
    listResource: (p, _body, query) => listRows(moduleOr404(String(p.resource)), rowsOf(String(p.resource)), query, p),
  };

  /* ---------- generic resource routes (not yet in the route table) ---------- */

  function genericResource(method: string, pathname: string, body: unknown): MockResponse | null {
    const m = /^\/api\/admin\/([a-z][a-z0-9-]*)(?:\/([^/]+))?(?:\/([a-z][a-z0-9-]*))?(?:\/([^/]+))?$/.exec(pathname);
    if (!m) return null;
    const [, name, rawId, action, subId] = m;
    const def = data.modules.find((d) => d.name === name);
    if (!def) return null;
    if (options.role !== 'admin') throw fail(403, 'forbidden', 'admin role required');
    const rows = (data.resources[def.name] ??= []);
    const id = rawId === undefined ? undefined : decodeURIComponent(rawId);
    const pk = def.primaryKey;
    const find = () => {
      const row = rows.find((r) => String(r[pk]) === id);
      if (!row) throw fail(404, 'not_found', 'no such row');
      return row;
    };
    if (id === undefined && method === 'post') {
      const input = (body ?? {}) as Record<string, Json>;
      // As the real createSchemaFor: a strict object of the writable fields; required fields
      // without a default must be present (and not null); unknown keys are refused.
      const writable = new Set(def.fields.filter((f) => !f.readOnly).map((f) => f.name));
      if (def.idStrategy === 'client' && !def.fields.some((f) => f.name === pk)) writable.add(pk);
      const unknown = Object.keys(input).filter((k) => !writable.has(k));
      if (unknown.length) throw fail(422, 'validation_failed', `unrecognized key(s): ${unknown.join(', ')}`);
      const row: Record<string, Json> = {};
      for (const f of def.fields) {
        if (f.readOnly) continue;
        const v = input[f.name] !== undefined ? input[f.name]! : (f.default as Json | undefined);
        if (v === undefined || v === null) {
          if (f.required) throw fail(422, 'validation_failed', `${f.name}: required`);
          row[f.name] = null;
        } else row[f.name] = v;
      }
      row[pk] = def.idStrategy === 'client' && typeof input[pk] === 'string' ? input[pk] : `${def.name}-${rows.length + 1}`;
      rows.push(row);
      audit('create', def.name, String(row[pk]), null, row);
      return { status: 201, body: row };
    }
    if (id !== undefined && action === undefined) {
      if (method === 'get') return { status: 200, body: find() };
      if (method === 'patch') {
        const row = find();
        const before = { ...row };
        const writable = new Set(def.fields.filter((f) => !f.readOnly && f.name !== pk).map((f) => f.name));
        const unknown = Object.keys((body ?? {}) as object).filter((k) => !writable.has(k));
        if (unknown.length) throw fail(422, 'validation_failed', `unrecognized key(s): ${unknown.join(', ')}`);
        for (const f of def.fields) if (!f.readOnly && (body as Record<string, Json>)[f.name] !== undefined) row[f.name] = (body as Record<string, Json>)[f.name]!;
        audit('update', def.name, id, before, row);
        return { status: 200, body: row };
      }
      if (method === 'delete') {
        const row = find();
        rows.splice(rows.indexOf(row), 1);
        audit('delete', def.name, id, row, null);
        return { status: 200, body: { outcome: 'deleted' } };
      }
    }
    if (id !== undefined && action !== undefined && def.actions.includes(action)) {
      find();
      if (method === 'post' && subId === undefined) {
        audit('test', def.name, id, null, { action });
        return { status: 202, body: { requestId: `${action}-${id}` } };
      }
      if (method === 'get' && subId !== undefined) return { status: 200, body: { requestId: subId, status: 'finished', samples: [] } };
    }
    return null;
  }

  return server;
}

/** Plain-text markdown of a draft, without an approval status line (as the contract says). */
function draftMarkdown(regionName: string, s: ReportDraft['sections']): string {
  const lines = [`# Post-window report: ${regionName}`, '', '## Summary', '', s.summary, '', '## Timeline (UTC)', ''];
  for (const t of s.timeline) lines.push(`- ${t.at} ${t.text}`);
  lines.push('', '## Impact by source', '');
  if (s.impactBySource.length === 0) lines.push('No source saw an event.');
  for (const a of s.impactBySource) lines.push(`- ${a.metro}: ${a.eventTypes.join(', ')}; peak loss ${a.peakLossPct ?? 0}%; ${a.durationMinutes} min`);
  lines.push('', '## Open questions', '');
  if (s.openQuestions.length === 0) lines.push('None.');
  for (const q of s.openQuestions) lines.push(`- ${q}`);
  return lines.join('\n') + '\n';
}
