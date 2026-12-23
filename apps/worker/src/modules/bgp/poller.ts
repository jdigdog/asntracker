import {
  RateLimitedError,
  isDue,
  makeMessage,
  rawKey,
  regionModes,
  type Campaign,
  type CoverageGap,
  type ModuleContext,
  type Region,
  type RegionMode,
  type Settings,
  type WatchedPrefix,
} from '@routemon/contracts';
import { minuteFloor, stateMessageId, storageSafe } from './ids';
import { regionByAsn } from './regions';
import { MAX_REFRESH_RANGES_PER_TICK, isOriginScanRow, originScanAsns, refreshWatchList, scanOrigins, staleRanges } from './watchlist';

/**
 * Route poller, run from the minute cron. Each watched prefix is polled at the cadence of its
 * region's mode (bgp.poll.baseline_minutes / window_minutes / settle_minutes); an unassigned
 * prefix follows the fastest mode any region is in. Every poll stores one bgp_state row and
 * emits bgp.ingested. Raising events is the detector's job.
 *
 * When a cadence has more prefixes than the per-tick cap, they are spread over the first minutes
 * of the period, and any remaining excess rotates every tick (see selectDue), so no prefix is
 * starved by the cap.
 *
 * Bounds: at most MAX_POLLS_PER_TICK calls per tick, POLL_CONCURRENCY at a time, each with the
 * provider's timeout. A rate-limit answer stops the tick and opens a "poll" coverage gap that
 * holds the retry time; no poll runs until then. The gap closes on the next successful poll.
 */

export const MAX_POLLS_PER_TICK = 30;
export const POLL_CONCURRENCY = 6;
/** Longest back-off after repeated rate limiting. */
export const MAX_BACKOFF_SECONDS = 1800;
const MIN_BACKOFF_SECONDS = 60;

type PollSettings = Pick<
  Settings,
  | 'bgp.poll.baseline_minutes'
  | 'bgp.poll.window_minutes'
  | 'bgp.poll.settle_minutes'
  | 'bgp.watchlist.refresh_hours'
  | 'cadence.window.margin_minutes'
  | 'cadence.settle.hours'
  | 'bgp.origin_scan.asns_per_tick'
  | 'bgp.origin_scan.max_prefixes_per_asn'
>;

export function pollPeriod(mode: RegionMode, s: PollSettings): number {
  if (mode === 'window') return s['bgp.poll.window_minutes'];
  if (mode === 'settle') return s['bgp.poll.settle_minutes'];
  return s['bgp.poll.baseline_minutes'];
}

/** Period for a watched prefix: its region's mode, or the fastest active mode when unassigned. */
export function prefixPeriod(regionId: string | null, modes: ReadonlyMap<string, RegionMode>, s: PollSettings): number {
  if (regionId !== null) return pollPeriod(modes.get(regionId) ?? 'baseline', s);
  return Math.min(pollPeriod('baseline', s), ...[...modes.values()].map((m) => pollPeriod(m, s)));
}

/* ---------- per-prefix scheduling ---------- */

const minuteOf = (tick: Date) => Math.floor(tick.getTime() / 60_000);

export interface DueCandidate {
  prefix: string;
  period: number;
}

/**
 * Picks this tick's polls. Prefixes sharing a period are ranked by prefix; rank i gets the
 * minute offset floor(i / cap) inside the period, so a period with more prefixes than the cap is
 * spread over the first minutes of the period instead of everything past the cap being dropped.
 * With at most `cap` prefixes per period every prefix polls on the period boundary, as before.
 *
 * When the due set still exceeds the cap (mixed periods, or a one-minute window cadence where
 * every prefix is due every minute), the order rotates by `cap` ranks each minute, so the cap
 * walks the whole list in ceil(n / cap) ticks and no prefix is starved.
 */
export function selectDue<T extends DueCandidate>(candidates: readonly T[], tick: Date, cap: number): { due: T[]; run: T[] } {
  const minute = minuteOf(tick);
  const c = Math.max(1, cap);
  const byPeriod = new Map<number, T[]>();
  for (const d of candidates) {
    if (!(d.period > 0)) continue;
    const list = byPeriod.get(d.period) ?? [];
    list.push(d);
    byPeriod.set(d.period, list);
  }
  const due: T[] = [];
  for (const [period, list] of byPeriod) {
    const p = Math.floor(period);
    list.sort((a, b) => a.prefix.localeCompare(b.prefix));
    list.forEach((d, i) => {
      if ((((minute - Math.floor(i / c)) % p) + p) % p === 0) due.push(d);
    });
  }
  const all = [...candidates].map((d) => d.prefix).sort();
  const n = all.length;
  const rank = new Map(all.map((p, i) => [p, i] as const));
  const start = n === 0 ? 0 : (minute * c) % n;
  const key = (d: T) => ((rank.get(d.prefix) ?? 0) - start + n) % n;
  due.sort((a, b) => key(a) - key(b));
  return { due, run: due.slice(0, c) };
}

/* ---------- rate-limit back-off, persisted in the open poll gap ---------- */

const RATE_LIMIT = /^rate limited; backoff (\d+)s; retry after (\S+)$/;

export function rateLimitReason(backoffSeconds: number, retryAt: string): string {
  return `rate limited; backoff ${backoffSeconds}s; retry after ${retryAt}`;
}

export function parseRateLimit(gap: Pick<CoverageGap, 'reason'> | null): { backoffSeconds: number; retryAt: string } | null {
  const m = gap ? RATE_LIMIT.exec(gap.reason) : null;
  return m ? { backoffSeconds: Number(m[1]), retryAt: m[2]! } : null;
}

/** Next back-off: the provider's retry time, at least double the previous back-off, capped. */
export function nextBackoff(tick: Date, providerRetryAt: string | null, previous: { backoffSeconds: number } | null): { backoffSeconds: number; retryAt: string } {
  const fromProvider = providerRetryAt ? Math.ceil((Date.parse(providerRetryAt) - tick.getTime()) / 1000) : 0;
  const doubled = previous ? previous.backoffSeconds * 2 : MIN_BACKOFF_SECONDS;
  const backoffSeconds = Math.min(MAX_BACKOFF_SECONDS, Math.max(MIN_BACKOFF_SECONDS, fromProvider, doubled));
  return { backoffSeconds, retryAt: new Date(tick.getTime() + backoffSeconds * 1000).toISOString() };
}

/* ---------- one tick ---------- */

export interface PollReport {
  campaignId: string;
  due: number;
  polled: number;
  stored: number;
  unchanged: number;
  failed: number;
  skippedOverCap: number;
  rateLimitedUntil: string | null;
  refreshed: string[];
  /** Region ASNs whose originated prefixes were looked up this tick. */
  originScan: number[];
  providerCalls: number;
}

async function pool<T>(items: readonly T[], limit: number, run: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await run(items[next++]!);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

export async function pollCampaign(ctx: ModuleContext, campaign: Campaign, tick: Date, settings: PollSettings): Promise<PollReport | null> {
  const provider = ctx.providers.bgpPoll;
  if (!provider) return null;
  const regions: Region[] = await ctx.repos.regions.listByCampaign(campaign.id);
  const modes = regionModes(regions, tick, settings);

  const report: PollReport = {
    campaignId: campaign.id,
    due: 0,
    polled: 0,
    stored: 0,
    unchanged: 0,
    failed: 0,
    skippedOverCap: 0,
    rateLimitedUntil: null,
    refreshed: [],
    originScan: [],
    providerCalls: 0,
  };

  const gap = await ctx.repos.coverageGaps.openGap('poll');
  const limited = parseRateLimit(gap);
  if (limited && Date.parse(limited.retryAt) > tick.getTime()) {
    report.rateLimitedUntil = limited.retryAt;
    ctx.log.info('bgp: polling paused after rate limiting', { until: limited.retryAt });
    return report;
  }

  let watched: WatchedPrefix[] = await ctx.repos.watchedPrefixes.list(campaign.id);
  // Refresh only on baseline-cadence ticks, so a failing lookup is retried a few times an hour
  // at most, never every minute during a window.
  const baselineTick = isDue(tick, pollPeriod('baseline', settings));
  const stale = baselineTick ? staleRanges(campaign, watched, tick, settings).slice(0, MAX_REFRESH_RANGES_PER_TICK) : [];
  let rateLimitedAt: string | null = null;
  if (stale.length > 0) {
    const r = await refreshWatchList(ctx, campaign, regions, watched, stale, tick, settings);
    report.providerCalls += r.calls;
    report.refreshed = r.ranges;
    rateLimitedAt = r.rateLimitedUntil;
    watched = await ctx.repos.watchedPrefixes.list(campaign.id);
  }
  // Prefixes the region ASNs originate outside the published ranges, a few ASNs per baseline tick.
  const scanAsns = baselineTick && !rateLimitedAt ? originScanAsns(regions, tick, settings['bgp.origin_scan.asns_per_tick'], pollPeriod('baseline', settings)) : [];
  if (scanAsns.length > 0 && provider.prefixesOriginatedBy) {
    const r = await scanOrigins(ctx, campaign, regions, watched, scanAsns, tick, settings['bgp.origin_scan.max_prefixes_per_asn'], pollPeriod('baseline', settings));
    report.providerCalls += r.calls;
    report.originScan = r.asns;
    rateLimitedAt = r.rateLimitedUntil;
    if (r.added > 0 || r.deactivated > 0) watched = await ctx.repos.watchedPrefixes.list(campaign.id);
  }

  // Published ranges are always polled, even before their first watch-list row exists.
  const candidates = new Map<string, WatchedPrefix>();
  for (const w of watched) if (w.active) candidates.set(w.prefix, w);
  for (const r of campaign.publishedRanges) {
    if (!candidates.has(r.prefix)) {
      const at = tick.toISOString();
      candidates.set(r.prefix, { campaignId: campaign.id, prefix: r.prefix, parentRange: r.prefix, regionId: null, origin: 'published', firstSeenAt: at, lastSeenAt: at, active: true });
    }
  }
  const selected = selectDue(
    // Origin-scan rows poll at baseline cadence, so they never crowd a window's own prefixes.
    [...candidates.values()].map((w) => ({ w, prefix: w.prefix, period: isOriginScanRow(w) ? pollPeriod('baseline', settings) : prefixPeriod(w.regionId, modes, settings) })),
    tick,
    MAX_POLLS_PER_TICK,
  );
  const due = selected.due;
  report.due = due.length;
  const run = rateLimitedAt ? [] : selected.run;
  report.skippedOverCap = rateLimitedAt ? 0 : due.length - run.length;
  if (report.skippedOverCap > 0) ctx.log.warn('bgp: poll cap reached; prefixes skipped this tick', { skipped: report.skippedOverCap, cap: MAX_POLLS_PER_TICK });

  const campaignAsns = [...new Set(regions.map((r) => r.asn))];
  const errors: string[] = [];
  await pool(run, POLL_CONCURRENCY, async ({ w }) => {
    if (rateLimitedAt) return;
    try {
      report.providerCalls += 1;
      const stored = await pollPrefix(ctx, campaign.id, w, regions, campaignAsns, tick);
      report.polled += 1;
      if (stored) report.stored += 1;
      else report.unchanged += 1;
    } catch (e) {
      if (e instanceof RateLimitedError) {
        rateLimitedAt ??= e.retryAt ?? tick.toISOString();
        return;
      }
      report.failed += 1;
      errors.push(String(e));
      ctx.log.warn('bgp: poll failed', { prefix: w.prefix, error: String(e) });
    }
  });

  if (rateLimitedAt) {
    const next = nextBackoff(tick, rateLimitedAt, limited);
    report.rateLimitedUntil = next.retryAt;
    if (gap) await ctx.repos.coverageGaps.close(gap.id, tick.toISOString());
    await ctx.repos.coverageGaps.open('poll', tick.toISOString(), rateLimitReason(next.backoffSeconds, next.retryAt));
    ctx.log.warn('bgp: rate limited; polling paused', { until: next.retryAt, backoffSeconds: next.backoffSeconds });
  } else if (report.polled > 0 && gap) {
    await ctx.repos.coverageGaps.close(gap.id, tick.toISOString());
  } else if (report.polled === 0 && report.failed > 0 && !gap) {
    await ctx.repos.coverageGaps.open('poll', tick.toISOString(), `poll failed: ${errors[0]}`.slice(0, 500));
  }
  if (report.due > 0) ctx.log.info('bgp: poll tick', { ...report });
  return report;
}

/**
 * Polls one prefix, maps its region from the campaign ASNs seen, stores the state and emits
 * bgp.ingested. Returns false when the provider's data time equals the latest stored row (no
 * new data, or a repeated tick): nothing is stored then.
 */
export async function pollPrefix(
  ctx: ModuleContext,
  campaignId: string,
  w: WatchedPrefix,
  regions: readonly Region[],
  campaignAsns: number[],
  tick: Date,
): Promise<boolean> {
  const { state, raw } = await ctx.providers.bgpPoll!.routesForPrefix(w.prefix, { campaignAsns, regionId: w.regionId });

  const byAsn = regionByAsn(state.campaignAsnsSeen, regions);
  let regionId = w.regionId;
  if (byAsn.regionId !== null && byAsn.regionId !== w.regionId) {
    regionId = byAsn.regionId;
    await ctx.repos.watchedPrefixes.assignRegion(campaignId, w.prefix, regionId);
    ctx.log.info('bgp: prefix region mapped', { prefix: w.prefix, regionId, evidence: 'asn' });
  }

  const latest = await ctx.repos.bgpStates.latest(w.prefix);
  if (latest && latest.polledAt === state.polledAt) return false;

  let key: string | null = null;
  try {
    key = rawKey('bgp-state', state.polledAt, `${storageSafe(w.prefix)}-${storageSafe(state.polledAt)}`);
    await ctx.raw.put(key, JSON.stringify(raw), { prefix: w.prefix, provider: ctx.providers.bgpPoll!.key });
  } catch (e) {
    key = null;
    ctx.log.warn('bgp: raw store write failed', { prefix: w.prefix, error: String(e) });
  }

  const id = await ctx.repos.bgpStates.insert({ ...state, prefix: w.prefix, regionId, rawKey: key });
  try {
    const share = new Map(state.origins.map((o) => [o.asn, o.peerShare]));
    await ctx.repos.asnSightings.recordPoll({
      prefix: w.prefix,
      regionId,
      polledAt: state.polledAt,
      seen: state.campaignAsnsSeen.map((asn) => ({ asn, peerShare: share.get(asn) ?? null })),
    });
  } catch (e) {
    // The state row is stored; the next stored poll of the prefix brings the sightings up to date.
    ctx.log.warn('bgp: sighting write failed', { prefix: w.prefix, error: String(e) });
  }
  await ctx.bus.send(
    makeMessage('bgp.ingested', {
      id: stateMessageId(id),
      emittedAt: tick.toISOString(),
      campaignId,
      kind: 'state',
      prefix: w.prefix,
      regionId,
      bgpStateId: id,
    }),
  );
  return true;
}

/** Cron entry: polls every campaign; one campaign failing does not stop the others. */
export async function pollTick(ctx: ModuleContext, at: Date): Promise<PollReport[]> {
  if (!ctx.providers.bgpPoll) return [];
  const tick = minuteFloor(at);
  const settings = await ctx.settings.all();
  const campaigns = await ctx.repos.campaigns.list();
  const out: PollReport[] = [];
  const results = await Promise.allSettled(campaigns.map((c) => pollCampaign(ctx, c, tick, settings)));
  results.forEach((r, i) => {
    if (r.status === 'fulfilled') {
      if (r.value) out.push(r.value);
    } else ctx.log.error('bgp: poll tick failed', { campaignId: campaigns[i]!.id, error: String(r.reason) });
  });
  return out;
}
