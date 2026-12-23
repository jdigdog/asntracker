import {
  Asn,
  CONTRACTS_VERSION,
  LookupFailedError,
  ReportDraft,
  reportDraftKey,
  type AsnInfo,
  type AsnSighting,
  type AsnRole,
  type LookupBudget,
  type AffectedSource,
  type BgpState,
  type CoverageGap,
  type Event,
  type EventRef,
  type EventType,
  type Hop,
  type Incident,
  type ModuleContext,
  type Page,
  type PageRequest,
  type Path,
  type Sample,
  type SampleMode,
  type Target,
  type api,
} from '@routemon/contracts';
import type { Identity } from './access';
import { HttpError, badRequest, checkRange, notFound, openRange, pageLimit, withCursor, type Range, type RequestSettings } from './http';

/**
 * Read-route handlers. Every handler does a bounded number of D1 queries: lists are read in
 * pages of the storage maximum and stop at the caps below, setting `truncated` where the
 * response has that flag. Query budgets per route are listed in the module README section of
 * index.ts.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Storage page size (MAX_PAGE_SIZE in contracts). */
const READ_PAGE = 500;

/** Caps on pages read per list in one request. */
export const CAPS = {
  timelineSamplePages: 20,
  timelineStatePages: 10,
  eventPages: 4,
  targetPages: 4,
  reportStatePages: 10,
  reportIncidentPages: 2,
} as const;

/**
 * Bounds on ASN name lookups in one /api/asns request: lookups that may go to the network
 * (cached answers cost nothing) and lookups in flight at once. The network lookups also come
 * out of the shared 5-minute quota (settings api.asn_names.lookups_per_5min).
 */
export const ASN_NAMES = { networkLookups: 25, concurrency: 8 } as const;

/** Ranges longer than this are served at hourly resolution (contract: "over 30 days"). */
export const HOURLY_AFTER_MS = 30 * DAY;

export interface ReadCtx {
  ctx: ModuleContext;
  settings: RequestSettings;
  identity: Identity;
  params: Record<string, unknown>;
}

const iso = (ms: number) => new Date(ms).toISOString();
const str = (v: unknown) => v as string;

/** Reads up to maxPages pages; `truncated` is true when more remained. */
async function readPages<T>(
  maxPages: number,
  fetchPage: (page: PageRequest) => Promise<Page<T>>,
): Promise<{ items: T[]; truncated: boolean }> {
  const items: T[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < maxPages; i++) {
    const page = await fetchPage(cursor ? { cursor, limit: READ_PAGE } : { limit: READ_PAGE });
    items.push(...page.items);
    if (!page.nextCursor) return { items, truncated: false };
    cursor = page.nextCursor;
  }
  return { items, truncated: true };
}

/* ---------- health, me, campaigns ---------- */

export function health(r: ReadCtx): api.HealthResponse {
  return { status: 'ok', environment: r.ctx.config.environment, contractsVersion: CONTRACTS_VERSION, at: r.ctx.clock.now().toISOString() };
}

export function me(r: ReadCtx): api.MeResponse {
  return { user: r.identity.user, role: r.identity.role };
}

/** Campaign notes are internal remarks from the seed: readers without a login get none. */
const shownCampaign = <C extends { notes: string[] }>(r: ReadCtx, c: C): C => (r.identity.authenticated ? c : { ...c, notes: [] });

export async function listCampaigns(r: ReadCtx): Promise<api.CampaignListResponse> {
  return { items: (await r.ctx.repos.campaigns.list()).map((c) => shownCampaign(r, c)) };
}

export async function getCampaign(r: ReadCtx): Promise<api.CampaignDetailResponse> {
  const found = await r.ctx.repos.campaigns.get(str(r.params.campaignId));
  if (!found) throw notFound('no such campaign');
  const campaign = shownCampaign(r, found);
  return { campaign, regions: await r.ctx.repos.regions.listByCampaign(campaign.id) };
}

/* ---------- ASN directory ---------- */

/** Distinct ASNs from the comma-separated list, in first-seen order. 400 when one is invalid. */
export function parseAsnList(raw: string): number[] {
  const out: number[] = [];
  const seen = new Set<number>();
  for (const part of raw.split(',')) {
    const parsed = Asn.safeParse(Number(part));
    if (!/^\d+$/.test(part) || !parsed.success) throw badRequest('invalid query parameter: asns');
    if (!seen.has(parsed.data)) {
      seen.add(parsed.data);
      out.push(parsed.data);
    }
  }
  return out;
}

/** Runs fn over items with at most `limit` calls in flight; results in item order. */
async function mapBounded<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/** Key of the shared /api/asns name lookup quota in lookup_quota. */
export const ASN_NAME_QUOTA_KEY = 'api.asn_names';
export const QUOTA_WINDOW_MS = 5 * MINUTE;

/**
 * Start of the window this isolate last saw spent. Until the window rolls, misses skip D1, so
 * requests for uncached ASNs cannot drive D1 writes once the quota is gone.
 */
let spentWindow = Number.NEGATIVE_INFINITY;

/** Tests only: forget the isolate's spent marker. */
export function resetNameQuotaMarker() {
  spentWindow = Number.NEGATIVE_INFINITY;
}

/** Units granted from the shared 5-minute quota; 0 when it is spent or cannot be read. */
async function takeNameQuota(r: ReadCtx, want: number): Promise<number> {
  const { ctx } = r;
  const now = ctx.clock.now().getTime();
  const start = Math.floor(now / QUOTA_WINDOW_MS) * QUOTA_WINDOW_MS;
  if (start === spentWindow) return 0;
  try {
    const granted = await ctx.repos.lookupQuotas.take(
      ASN_NAME_QUOTA_KEY,
      new Date(start).toISOString(),
      want,
      r.settings.get('api.asn_names.lookups_per_5min'),
      new Date(start - DAY).toISOString(),
    );
    if (granted < want) spentWindow = start;
    return granted;
  } catch (e) {
    if (e instanceof HttpError) throw e;
    ctx.log.warn('asn name quota unavailable', { module: 'api', error: String(e) });
    return 0;
  }
}

export async function listAsns(r: ReadCtx): Promise<api.AsnListResponse> {
  const { ctx } = r;
  const asns = parseAsnList(str(r.params.asns));
  const campaign = await ctx.repos.campaigns.get(str(r.params.campaignId));
  if (!campaign) throw badRequest('no such campaign');
  const [regions, sources] = await Promise.all([ctx.repos.regions.listByCampaign(campaign.id), ctx.repos.sources.list(campaign.id)]);

  // Roles from seed and D1 data only; the first matching role wins.
  const roleSets: [AsnRole, Set<number>][] = [
    ['region', new Set(regions.map((g) => g.asn))],
    ['excluded_source', new Set(campaign.excludedSourceAsns)],
    ['probe_network', new Set(sources.flatMap((s) => (s.asn === null ? [] : [s.asn])))],
  ];
  const roleOf = (asn: number): AsnRole => roleSets.find(([, set]) => set.has(asn))?.[0] ?? 'other';

  // Names: no repository looks up hop names by ASN, so they come from the name lookup alone.
  // First pass answers from the cache only. Misses then take units from the shared 5-minute
  // quota in D1 (every isolate counts against it), at most ASN_NAMES.networkLookups per request,
  // so public traffic cannot spend the API quota that BGP polling and enrichment depend on.
  const lookup = ctx.providers.asnNames;
  const nameOf = (budget: LookupBudget) => async (asn: number): Promise<string | null | undefined> => {
    if (!lookup) return null;
    try {
      return await lookup.name(asn, { budget });
    } catch (e) {
      if (!(e instanceof LookupFailedError)) ctx.log.warn('asn name lookup failed', { module: 'api', asn, error: String(e) });
      return undefined;
    }
  };
  const names = await mapBounded(asns, ASN_NAMES.concurrency, nameOf({ remaining: 0 }));
  const misses = lookup ? asns.flatMap((_asn, i) => (names[i] === undefined ? [i] : [])) : [];
  if (misses.length > 0) {
    const granted = await takeNameQuota(r, Math.min(misses.length, ASN_NAMES.networkLookups));
    if (granted > 0) {
      const budget: LookupBudget = { remaining: granted };
      const second = await mapBounded(
        misses.map((i) => asns[i]!),
        ASN_NAMES.concurrency,
        nameOf(budget),
      );
      misses.forEach((i, k) => (names[i] = second[k]));
    }
  }
  const items: AsnInfo[] = asns.map((asn, i) => ({ asn, name: names[i] ?? null, role: roleOf(asn) }));
  return { items };
}

/* ---------- campaign ASN announcements ---------- */

/** Most sightings one announcements response reads (one row per region ASN and prefix). */
export const ANNOUNCEMENT_SIGHTINGS = 2000;

export async function asnAnnouncements(r: ReadCtx): Promise<api.AsnAnnouncementsResponse> {
  const { ctx } = r;
  const campaign = await ctx.repos.campaigns.get(str(r.params.campaignId));
  if (!campaign) throw notFound('no such campaign');
  const [regions, watchedRows] = await Promise.all([
    ctx.repos.regions.listByCampaign(campaign.id).then((all) => all.filter((g) => g.enabled)),
    ctx.repos.watchedPrefixes.list(campaign.id, { activeOnly: true }),
  ]);
  // Only an actively watched prefix is still polled, so only its open sightings count as live.
  // Published ranges are polled even before their first watch-list row exists.
  const watched = new Set([...watchedRows.map((w) => w.prefix), ...campaign.publishedRanges.map((p) => p.prefix)]);
  const read = await ctx.repos.asnSightings.list([...new Set(regions.map((g) => g.asn))], ANNOUNCEMENT_SIGHTINGS + 1);
  const truncated = read.length > ANNOUNCEMENT_SIGHTINGS;
  const sightings = read.slice(0, ANNOUNCEMENT_SIGHTINGS).map((s) => ({ ...s, watched: watched.has(s.prefix) }));
  type Seen = AsnSighting & { watched: boolean };
  const isLive = (s: Seen) => s.goneAt === null && s.watched;
  const byAsn = new Map<number, Seen[]>();
  for (const s of sightings) {
    let list = byAsn.get(s.asn);
    if (!list) byAsn.set(s.asn, (list = []));
    list.push(s);
  }
  const min = (xs: string[]) => (xs.length === 0 ? null : xs.reduce((a, b) => (b < a ? b : a)));
  const max = (xs: string[]) => (xs.length === 0 ? null : xs.reduce((a, b) => (b > a ? b : a)));

  const items: api.AsnAnnouncement[] = regions.map((g) => {
    const seen = byAsn.get(g.asn) ?? [];
    const live = seen.filter(isLive);
    const prefixes = [...seen]
      .sort((a, b) => Number(!isLive(a)) - Number(!isLive(b)) || b.lastSeenAt.localeCompare(a.lastSeenAt) || a.prefix.localeCompare(b.prefix))
      .map(({ asn: _asn, ...rest }) => rest);
    return {
      asn: g.asn,
      regionId: g.id,
      regionName: g.name,
      window: { start: g.windowStart, end: g.windowEnd },
      status: live.length > 0 ? 'announcing' : seen.length > 0 ? 'withdrawn' : 'not_seen',
      firstSeenAt: min(seen.map((s) => s.firstSeenAt)),
      lastSeenAt: max(seen.map((s) => s.lastSeenAt)),
      prefixes,
    };
  });
  const rank = { announcing: 0, withdrawn: 1, not_seen: 2 } as const;
  items.sort((a, b) => rank[a.status] - rank[b.status] || a.window.start.localeCompare(b.window.start) || a.asn - b.asn);
  const announcing = items.filter((i) => i.status === 'announcing');
  return {
    campaignId: campaign.id,
    at: ctx.clock.now().toISOString(),
    announcingCount: announcing.length,
    latestFirstSeenAt: max(announcing.flatMap((i) => i.prefixes.filter((p) => p.goneAt === null && p.watched).map((p) => p.liveSince))),
    items,
    truncated,
  };
}

/* ---------- mesh ---------- */

const pairKey = (sourceId: string, targetId: string) => `${sourceId}|${targetId}`;

export async function mesh(r: ReadCtx): Promise<api.MeshResponse> {
  const { ctx, settings } = r;
  const at = typeof r.params.at === 'string' ? iso(Date.parse(r.params.at)) : ctx.clock.now().toISOString();
  const campaign = await ctx.repos.campaigns.get(str(r.params.campaignId));
  if (!campaign) throw notFound('no such campaign');
  const atMs = Date.parse(at);
  const lookbackMinutes = 2 * settings.get('cadence.baseline.mtr_minutes');
  const shiftLookbackMs = settings.get('api.max_range_hours') * HOUR;

  const [regions, allSources, targetRows, latest] = await Promise.all([
    ctx.repos.regions.listByCampaign(campaign.id),
    ctx.repos.sources.list(campaign.id),
    readPages(CAPS.targetPages, (p) => ctx.repos.targets.list({ campaignId: campaign.id }, p)),
    ctx.repos.samples.latestPerPair(campaign.id, at, lookbackMinutes),
  ]);
  const targets = targetRows.items.filter((t) => t.state !== 'retired');
  const sources = allSources.filter((s) => s.fallbackFor === null);
  const primaryOf = new Map(allSources.map((s) => [s.id, s.fallbackFor ?? s.id]));

  // Latest sample per (primary slot, target): a fallback row's samples fill its primary's cell.
  const cellSample = new Map<string, Sample>();
  for (const s of latest) {
    if (s.mode === 'adhoc') continue;
    const key = pairKey(primaryOf.get(s.sourceId) ?? s.sourceId, s.targetId);
    const prev = cellSample.get(key);
    if (!prev || prev.measuredAt < s.measuredAt) cellSample.set(key, s);
  }

  // Events per region with targets: impact events near `at`, path shifts over the longer lookback.
  const regionIds = [...new Set(targets.map((t) => t.regionId))];
  const impactRange: Range = { from: iso(atMs - lookbackMinutes * MINUTE), to: at };
  const shiftRange: Range = { from: iso(atMs - shiftLookbackMs), to: at };
  const perRegion = await Promise.all(
    regionIds.flatMap((regionId) => [
      readPages(CAPS.eventPages, (p) => ctx.repos.events.list({ regionId, types: ['LOSS', 'LATENCY'], range: impactRange }, p)),
      readPages(CAPS.eventPages, (p) => ctx.repos.events.list({ regionId, types: ['AS_PATH_SHIFT'], range: shiftRange }, p)),
    ]),
  );
  const events = perRegion.flatMap((x) => x.items);
  const degraded = new Set<string>();
  const lastShift = new Map<string, Event>();
  for (const e of events) {
    if (!e.sourceId || !e.targetId) continue;
    const key = pairKey(primaryOf.get(e.sourceId) ?? e.sourceId, e.targetId);
    if (e.type === 'AS_PATH_SHIFT') {
      const prev = lastShift.get(key);
      if (!prev || prev.occurredAt <= e.occurredAt) lastShift.set(key, e);
    } else {
      const s = cellSample.get(key);
      if (s && (e.occurredAt === s.measuredAt || refIs(e.after, 'sample', s.id))) degraded.add(key);
    }
  }

  const pathIds = new Set<number>();
  for (const s of cellSample.values()) if (s.pathId !== null) pathIds.add(s.pathId);
  for (const e of lastShift.values()) if (e.after?.kind === 'path') pathIds.add(Number(e.after.id));
  const pathById = new Map((await ctx.repos.paths.getMany([...pathIds])).map((p) => [p.id, p]));
  const asHashOf = new Map([...pathById].map(([id, p]) => [id, p.asHash]));
  const regionAsn = new Map(regions.map((g) => [g.id, g.asn]));

  const cells: api.MeshResponse['cells'] = [];
  for (const source of sources) {
    for (const target of targets) {
      const key = pairKey(source.id, target.id);
      const s = cellSample.get(key) ?? null;
      cells.push({
        sourceId: source.id,
        targetId: target.id,
        state: cellState(target, s, degraded.has(key), lastShift.get(key), asHashOf),
        sampleId: s?.id ?? null,
        measuredAt: s?.measuredAt ?? null,
        lossPct: s?.lossPct ?? null,
        rttAvgMs: s?.rttAvgMs ?? null,
        onRegionAsn: onRegionAsn(s, s?.pathId != null ? pathById.get(s.pathId) : undefined, regionAsn.get(target.regionId)),
      });
    }
  }
  // Admin notes and override reasons are free text written by admins: not for anonymous readers.
  const shown = r.identity.authenticated ? targets : targets.map((t) => ({ ...t, notes: null, overrideReason: null }));
  return { campaignId: campaign.id, at, sources, targets: shown, regions, cells };
}

/**
 * Whether the sample's AS path (the ASNs of its answered hops) contains the region ASN. Null
 * when the sample did not reach the target, has no path, or no hop has a known ASN.
 */
export function onRegionAsn(s: Sample | null, path: Path | undefined, regionAsn: number | undefined): boolean | null {
  if (!s || s.status !== 'ok' || s.reached !== true || !path || regionAsn === undefined) return null;
  const asns = path.hops.flatMap((h) => (h.answered && h.asn !== null ? [h.asn] : []));
  if (asns.length === 0) return null;
  return asns.includes(regionAsn);
}

function refIs(ref: EventRef | null, kind: EventRef['kind'], id: string | number): boolean {
  return ref !== null && ref.kind === kind && String(ref.id) === String(id);
}

/**
 * Cell state, most important first: learning target, no usable sample (never read as loss),
 * unreachable, degraded (a LOSS or LATENCY event for this sample), path_shifted (the sample is
 * on the path the pair's latest AS_PATH_SHIFT event moved it to), unchanged.
 */
function cellState(
  target: Target,
  s: Sample | null,
  degraded: boolean,
  shift: Event | undefined,
  asHashOf: Map<number, string | null>,
): api.MeshCellState {
  if (target.state === 'learning') return 'learning';
  if (!s || s.status !== 'ok') return 'no_data';
  if (s.reached === false) return 'unreachable';
  if (degraded) return 'degraded';
  if (shift?.after) {
    if (shift.after.kind === 'sample' && String(shift.after.id) === String(s.id)) return 'path_shifted';
    if (shift.after.kind === 'path' && s.pathId !== null) {
      const now = asHashOf.get(s.pathId);
      const shifted = asHashOf.get(Number(shift.after.id));
      if (s.pathId === Number(shift.after.id) || (now != null && now === shifted)) return 'path_shifted';
    }
  }
  return 'unchanged';
}

/* ---------- timeline ---------- */

const BUCKET_MINUTES: Record<api.Resolution, number> = { raw: 1, '5m': 5, '1h': 60 };

function cadenceMinutes(mode: SampleMode, settings: RequestSettings): number {
  if (mode === 'window') return settings.get('cadence.window.mtr_minutes');
  if (mode === 'settle') return settings.get('cadence.settle.mtr_minutes');
  return settings.get('cadence.baseline.mtr_minutes');
}

/** Higher is worse; used to pick the sample that represents a bucket. */
function badness(s: Sample): number {
  if (s.status !== 'ok') return -1;
  if (s.reached === false) return 1000;
  return s.lossPct ?? 0;
}

export async function timeline(r: ReadCtx): Promise<api.TimelineResponse> {
  const { ctx, settings } = r;
  const range = checkRange(str(r.params.from), str(r.params.to), settings.get('api.max_range_hours'));
  const region = await ctx.repos.regions.get(str(r.params.regionId));
  if (!region) throw notFound('no such region');
  const long = Date.parse(range.to) - Date.parse(range.from) > HOURLY_AFTER_MS;
  const resolution: api.Resolution = long ? '1h' : ((r.params.resolution as api.Resolution | undefined) ?? 'raw');
  const bucketMs = BUCKET_MINUTES[resolution] * MINUTE;

  const [samples, states, buckets, gaps, events] = await Promise.all([
    readPages(CAPS.timelineSamplePages, (p) => ctx.repos.samples.listForRegion(region.id, range, p)),
    readPages(CAPS.timelineStatePages, (p) => ctx.repos.bgpStates.listForRegion(region.id, range, p)),
    ctx.repos.bgpUpdates.bucketsForRegion(region.id, range, BUCKET_MINUTES[resolution]),
    ctx.repos.coverageGaps.listForRange(range),
    readPages(CAPS.eventPages, (p) => ctx.repos.events.list({ regionId: region.id, range }, p)),
  ]);

  // Lanes: one per source-target pair, in first-seen order of the (time-ordered) samples.
  const lanes = new Map<string, Sample[]>();
  for (const s of samples.items) {
    if (s.mode === 'adhoc') continue;
    const key = pairKey(s.sourceId, s.targetId);
    const lane = lanes.get(key);
    if (lane) lane.push(s);
    else lanes.set(key, [s]);
  }
  const picked = new Map<string, Sample[]>();
  const pathIds = new Set<number>();
  for (const [key, lane] of lanes) {
    const points = resolution === 'raw' ? lane : downsample(lane, bucketMs);
    picked.set(key, points);
    for (const s of points) if (s.pathId !== null) pathIds.add(s.pathId);
  }
  const asHashOf = new Map((await ctx.repos.paths.getMany([...pathIds])).map((p) => [p.id, p.asHash]));

  const sourceLanes: api.TimelineResponse['sourceLanes'] = [];
  for (const [key, lane] of lanes) {
    const first = lane[0]!;
    sourceLanes.push({
      sourceId: first.sourceId,
      targetId: first.targetId,
      points: picked.get(key)!.map((s) => ({
        t: s.measuredAt,
        sampleId: s.id,
        status: s.status,
        pathId: s.pathId,
        asHash: s.pathId === null ? null : (asHashOf.get(s.pathId) ?? null),
        reached: s.reached,
        lossPct: s.lossPct,
        rttAvgMs: s.rttAvgMs,
      })),
      gaps: laneGaps(key, lane, settings),
    });
  }

  return {
    regionId: region.id,
    from: range.from,
    to: range.to,
    resolution,
    window: { start: region.windowStart, end: region.windowEnd },
    bgpLane: {
      states: resolution === 'raw' ? states.items : thinStates(states.items, bucketMs),
      updateBuckets: buckets,
      gaps,
    },
    sourceLanes,
    events: events.items,
    truncated: samples.truncated || states.truncated || events.truncated,
  };
}

/** One sample per bucket: the worst one (unreachable, then highest loss), latest on ties. */
function downsample(lane: Sample[], bucketMs: number): Sample[] {
  const out: Sample[] = [];
  let bucket = Number.NaN;
  for (const s of lane) {
    const b = Math.floor(Date.parse(s.measuredAt) / bucketMs);
    if (b !== bucket) {
      out.push(s);
      bucket = b;
    } else if (badness(s) >= badness(out[out.length - 1]!)) {
      out[out.length - 1] = s;
    }
  }
  return out;
}

const stateSignature = (s: BgpState) =>
  JSON.stringify([s.origins.map((o) => [o.asn, o.peerShare]), s.campaignAsnPresent, s.campaignAsnsSeen, s.distinctPathCount]);

/** Per prefix: the first state of each bucket, plus every state that differs from the one before. */
function thinStates(states: BgpState[], bucketMs: number): BgpState[] {
  const last = new Map<string, { bucket: number; sig: string }>();
  return states.filter((s) => {
    const bucket = Math.floor(Date.parse(s.polledAt) / bucketMs);
    const sig = stateSignature(s);
    const prev = last.get(s.prefix);
    last.set(s.prefix, { bucket, sig });
    return !prev || prev.bucket !== bucket || prev.sig !== sig;
  });
}

/**
 * Gaps in a source lane, so the UI shows "no data" rather than "no change": runs of samples
 * without a usable result, and spacing well beyond the expected cadence.
 */
function laneGaps(key: string, lane: Sample[], settings: RequestSettings): CoverageGap[] {
  const gaps: CoverageGap[] = [];
  const gap = (startedAt: string, endedAt: string | null, reason: string) =>
    gaps.push({ id: `lane:${key}:${startedAt}`, feed: 'poll', startedAt, endedAt, reason });
  let runStart: Sample | null = null;
  lane.forEach((s, i) => {
    const prev = i > 0 ? lane[i - 1]! : null;
    if (prev) {
      const allowed = 2.5 * Math.max(cadenceMinutes(prev.mode, settings), cadenceMinutes(s.mode, settings)) * MINUTE;
      if (Date.parse(s.measuredAt) - Date.parse(prev.measuredAt) > allowed) gap(prev.measuredAt, s.measuredAt, 'no samples');
    }
    if (s.status !== 'ok') runStart ??= s;
    else if (runStart) {
      gap(runStart.measuredAt, s.measuredAt, `no result: ${runStart.status}`);
      runStart = null;
    }
  });
  if (runStart) gap((runStart as Sample).measuredAt, null, `no result: ${(runStart as Sample).status}`);
  return gaps;
}

/* ---------- paths ---------- */

export async function samplePath(r: ReadCtx): Promise<api.SamplePathResponse> {
  const sample = await r.ctx.repos.samples.get(r.params.sampleId as number);
  if (!sample) throw notFound('no such sample');
  return { sample, path: sample.pathId === null ? null : await r.ctx.repos.paths.get(sample.pathId) };
}

async function pathForRef(ctx: ModuleContext, ref: EventRef | null): Promise<Path | null> {
  if (!ref) return null;
  if (ref.kind === 'path') return ctx.repos.paths.get(Number(ref.id));
  if (ref.kind === 'sample') {
    const s = await ctx.repos.samples.get(Number(ref.id));
    return s?.pathId != null ? ctx.repos.paths.get(s.pathId) : null;
  }
  return null;
}

/** Answered hops grouped into consecutive runs of the same ASN. Silent hops are skipped. */
export function asBlocks(hops: readonly Hop[]): api.AsBlock[] {
  const out: api.AsBlock[] = [];
  for (const h of [...hops].sort((a, b) => a.ttl - b.ttl)) {
    if (!h.answered) continue;
    const last = out[out.length - 1];
    if (last && last.asn === h.asn) last.ttls.push(h.ttl);
    else out.push({ asn: h.asn, asnName: h.asnName, ttls: [h.ttl] });
  }
  return out;
}

export async function eventPaths(r: ReadCtx): Promise<api.EventPathsResponse> {
  const event = await r.ctx.repos.events.get(str(r.params.eventId));
  if (!event) throw notFound('no such event');
  const [before, after] = await Promise.all([pathForRef(r.ctx, event.before), pathForRef(r.ctx, event.after)]);
  const blocksBefore = before ? asBlocks(before.hops) : [];
  const blocksAfter = after ? asBlocks(after.hops) : [];
  const asns = (b: api.AsBlock[]) => new Set(b.flatMap((x) => (x.asn === null ? [] : [x.asn])));
  const a = asns(blocksBefore);
  const b = asns(blocksAfter);
  return {
    event,
    before,
    after,
    diff: {
      blocksBefore,
      blocksAfter,
      addedAsns: [...b].filter((x) => !a.has(x)),
      removedAsns: [...a].filter((x) => !b.has(x)),
    },
  };
}

/* ---------- BGP AS_PATH Sankey ---------- */

export async function asPaths(r: ReadCtx): Promise<api.AsPathsResponse> {
  const { ctx, settings } = r;
  const range = checkRange(str(r.params.from), str(r.params.to), settings.get('api.max_range_hours'));
  const prefix = str(r.params.prefix);
  const rows = await ctx.repos.bgpUpdates.asPathsForPrefix(prefix, range, settings.get('api.max_page_size'));
  const nodes = new Map<string, number>();
  const links = new Map<string, { source: string; target: string; value: number }>();
  for (const { asPath, count } of rows) {
    const collapsed = asPath.filter((asn, i) => i === 0 || asPath[i - 1] !== asn);
    const ids = collapsed.map((asn, i) => {
      const id = `${i}:${asn}`;
      nodes.set(id, asn);
      return id;
    });
    for (let i = 0; i + 1 < ids.length; i++) {
      const key = `${ids[i]}>${ids[i + 1]}`;
      const link = links.get(key) ?? { source: ids[i]!, target: ids[i + 1]!, value: 0 };
      link.value += count;
      links.set(key, link);
    }
  }
  return { prefix, ...range, nodes: [...nodes].map(([id, asn]) => ({ id, asn })), links: [...links.values()] };
}

/* ---------- incidents ---------- */

export async function listIncidents(r: ReadCtx): Promise<api.IncidentPage> {
  const p = r.params;
  const range = openRange(p.from, p.to, r.ctx.clock.now());
  const limit = pageLimit(p.limit, r.settings);
  return withCursor(() =>
    r.ctx.repos.incidents.list(
      {
        ...(p.campaignId !== undefined ? { campaignId: str(p.campaignId) } : {}),
        ...(p.regionId !== undefined ? { regionId: str(p.regionId) } : {}),
        ...(p.status !== undefined ? { status: p.status as Incident['status'] } : {}),
        ...(range ? { range } : {}),
      },
      { limit, ...(p.cursor !== undefined ? { cursor: str(p.cursor) } : {}) },
    ),
  );
}

export async function getIncident(r: ReadCtx): Promise<api.IncidentDetailResponse> {
  const incident = await r.ctx.repos.incidents.get(str(r.params.incidentId));
  if (!incident) throw notFound('no such incident');
  const events = await readPages(CAPS.eventPages, (p) => r.ctx.repos.events.list({ incidentId: incident.id }, p));
  return { incident, events: events.items };
}

/* ---------- post-window report ---------- */

export async function report(r: ReadCtx): Promise<api.ReportResponse> {
  const { ctx, settings } = r;
  const region = await ctx.repos.regions.get(str(r.params.regionId));
  if (!region) throw notFound('no such region');
  const start = Date.parse(region.windowStart) - settings.get('cadence.window.margin_minutes') * MINUTE;
  const end = Date.parse(region.windowEnd) + settings.get('cadence.settle.hours') * HOUR;
  const range: Range = { from: iso(start), to: iso(end) };

  const [watched, states, incidents] = await Promise.all([
    ctx.repos.watchedPrefixes.list(region.campaignId),
    readPages(CAPS.reportStatePages, (p) => ctx.repos.bgpStates.listForRegion(region.id, range, p)),
    readPages(CAPS.reportIncidentPages, (p) => ctx.repos.incidents.list({ regionId: region.id, range }, p)),
  ]);

  const prefixes = new Map<string, { flipAt: string | null; fullVisibilityAt: string | null }>();
  for (const w of watched) if (w.regionId === region.id) prefixes.set(w.prefix, { flipAt: null, fullVisibilityAt: null });
  for (const s of states.items) {
    const entry = prefixes.get(s.prefix) ?? { flipAt: null, fullVisibilityAt: null };
    prefixes.set(s.prefix, entry);
    if (!entry.flipAt && s.campaignAsnsSeen.includes(region.asn)) entry.flipAt = s.polledAt;
    const share = s.origins.filter((o) => o.asn === region.asn).reduce((sum, o) => sum + o.peerShare, 0);
    if (!entry.fullVisibilityAt && share >= 1) entry.fullVisibilityAt = s.polledAt;
  }

  // Newest first from storage; the report lists them in time order.
  const ordered = [...incidents.items].reverse();
  const impacted = new Map<string, AffectedSource>();
  for (const inc of ordered) {
    for (const a of inc.summary?.sourcesAffected ?? []) {
      const prev = impacted.get(a.sourceId);
      if (!prev) {
        impacted.set(a.sourceId, { ...a, eventTypes: [...a.eventTypes] });
        continue;
      }
      prev.eventTypes = [...new Set<EventType>([...prev.eventTypes, ...a.eventTypes])];
      prev.peakLossPct = prev.peakLossPct === null ? a.peakLossPct : a.peakLossPct === null ? prev.peakLossPct : Math.max(prev.peakLossPct, a.peakLossPct);
      prev.durationMinutes += a.durationMinutes;
    }
  }

  const complete =
    ctx.clock.now().getTime() >= end && !states.truncated && !incidents.truncated && ordered.every((i) => i.status === 'closed');
  return {
    regionId: region.id,
    window: { start: region.windowStart, end: region.windowEnd },
    prefixes: [...prefixes].sort(([a], [b]) => a.localeCompare(b)).map(([prefix, v]) => ({ prefix, ...v })),
    impactedSources: [...impacted.values()],
    incidents: ordered,
    complete,
  };
}

/* ---------- post-window report draft ---------- */

/**
 * The draft the ai module wrote for the region's current window (raw store, reportDraftKey).
 *
 * A stored draft that does not parse answers 500 and is logged, not 404: the object exists, so
 * "not written yet" would be false, and the ai module never rewrites an existing key, so a 404
 * would hide a fault that needs an operator for good.
 */
export async function reportDraft(r: ReadCtx): Promise<api.ReportDraftResponse> {
  const { ctx } = r;
  const region = await ctx.repos.regions.get(str(r.params.regionId));
  if (!region) throw notFound('no such region');
  const key = reportDraftKey(region.id, region.windowEnd);
  const body = await ctx.raw.get(key);
  if (body === null) throw notFound('no report draft for this region yet');
  let parsed: ReturnType<typeof ReportDraft.safeParse> | null = null;
  try {
    parsed = ReportDraft.safeParse(JSON.parse(body));
  } catch {
    parsed = null;
  }
  if (!parsed?.success) {
    ctx.log.error('stored report draft is invalid', { module: 'api', key, error: parsed ? parsed.error.issues.slice(0, 3).map((i) => i.message).join('; ') : 'not JSON' });
    throw new HttpError(500, 'internal', 'stored report draft is invalid');
  }
  // Readers without a login see a draft only once an admin has approved it.
  // and without the approving admin's address.
  if (r.identity.authenticated) return { draft: parsed.data };
  if (parsed.data.status !== 'approved') throw notFound('no report draft for this region yet');
  return { draft: { ...parsed.data, approvedBy: parsed.data.approvedBy === null ? null : 'admin' } };
}
