import {
  RateLimitedError,
  type Campaign,
  type ModuleContext,
  type Region,
  type Settings,
  type Target,
  type WatchedPrefix,
} from '@routemon/contracts';
import { isAddress, within } from './cidr';
import { chooseRegion, regionByAsn } from './regions';

/**
 * The watch list: every published range of a campaign, plus the announced more-specific
 * prefixes inside each range, refreshed every `bgp.watchlist.refresh_hours`. Discovered
 * prefixes that are no longer announced are deactivated, never deleted.
 */

/**
 * Upper bound on discovered prefixes kept per published range: every /24 of a /18. Bounds rows,
 * poll calls and the D1 queries of one refresh (two per prefix).
 */
export const MAX_DISCOVERED_PER_RANGE = 64;
/** Ranges refreshed per tick, oldest first; the rest follow on later baseline ticks. */
export const MAX_REFRESH_RANGES_PER_TICK = 2;

const HOUR = 3_600_000;

/** Published ranges whose row is missing or older than the refresh period, missing first, then oldest first. */
export function staleRanges(campaign: Pick<Campaign, 'publishedRanges'>, watched: readonly WatchedPrefix[], now: Date, settings: Pick<Settings, 'bgp.watchlist.refresh_hours'>): string[] {
  const byPrefix = new Map(watched.map((w) => [w.prefix, w]));
  const cutoff = now.getTime() - settings['bgp.watchlist.refresh_hours'] * HOUR;
  const age = (range: string) => {
    const row = byPrefix.get(range);
    return !row || row.origin !== 'published' ? -Infinity : Date.parse(row.lastSeenAt);
  };
  return [...new Set(campaign.publishedRanges.map((r) => r.prefix))]
    .filter((range) => age(range) <= cutoff)
    .sort((a, b) => age(a) - age(b) || 0); // stable: ties keep the campaign's order
}

/** Target addresses per region: literal IP hosts plus addresses the probes resolved recently. */
export async function targetAddresses(ctx: ModuleContext, campaignId: string, now: Date, lookbackMinutes: number): Promise<Map<string, string[]>> {
  const out = new Map<string, Set<string>>();
  const add = (regionId: string, addr: string | null) => {
    if (!addr || !isAddress(addr)) return;
    let set = out.get(regionId);
    if (!set) out.set(regionId, (set = new Set()));
    set.add(addr);
  };
  let cursor: string | undefined;
  do {
    const page = await ctx.repos.targets.list({ campaignId, enabled: true }, { cursor, limit: 500 });
    for (const t of page.items as Target[]) if (t.state !== 'retired') add(t.regionId, t.host);
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  for (const s of await ctx.repos.samples.latestPerPair(campaignId, now.toISOString(), lookbackMinutes)) add(s.regionId, s.resolvedAddress);
  return new Map([...out].map(([k, v]) => [k, [...v]]));
}

export interface RefreshReport {
  ranges: string[];
  discovered: number;
  deactivated: number;
  failed: { range: string; error: string }[];
  /** Set when the provider rate-limited a call; the remaining ranges were skipped. */
  rateLimitedUntil: string | null;
  calls: number;
}

/**
 * Refreshes the given published ranges. A range whose lookup fails keeps its rows as they are
 * (nothing is deactivated on a failed lookup) and stays stale, so a later tick retries it.
 */
export async function refreshWatchList(
  ctx: ModuleContext,
  campaign: Campaign,
  regions: readonly Region[],
  existing: readonly WatchedPrefix[],
  ranges: readonly string[],
  now: Date,
  settings: Pick<Settings, 'bgp.watchlist.refresh_hours'>,
): Promise<RefreshReport> {
  const provider = ctx.providers.bgpPoll;
  const report: RefreshReport = { ranges: [...ranges], discovered: 0, deactivated: 0, failed: [], rateLimitedUntil: null, calls: 0 };
  if (!provider || ranges.length === 0) return report;

  const at = now.toISOString();
  const byPrefix = new Map(existing.map((w) => [w.prefix, w]));
  const published = new Set(campaign.publishedRanges.map((r) => r.prefix));
  const addresses = await targetAddresses(ctx, campaign.id, now, settings['bgp.watchlist.refresh_hours'] * 60);

  for (const range of ranges) {
    let announced: string[];
    try {
      report.calls += 1;
      announced = await provider.prefixesWithin(range);
    } catch (e) {
      if (e instanceof RateLimitedError) {
        report.rateLimitedUntil = e.retryAt ?? new Date(now.getTime() + 2 * 60_000).toISOString();
        break;
      }
      report.failed.push({ range, error: String(e) });
      ctx.log.warn('bgp: watch-list lookup failed', { range, error: String(e) });
      continue;
    }
    // More-specifics only; a nested published range is watched under its own row.
    const discovered = announced.filter((p) => p !== range && within(p, range) && !published.has(p)).slice(0, MAX_DISCOVERED_PER_RANGE);
    if (announced.length > discovered.length + 1) {
      ctx.log.warn('bgp: watch-list entries skipped', { range, announced: announced.length, kept: discovered.length });
    }
    for (const prefix of [range, ...discovered]) {
      const prev = byPrefix.get(prefix);
      const latest = await ctx.repos.bgpStates.latest(prefix);
      const choice = chooseRegion(prefix, latest?.campaignAsnsSeen ?? [], regions, addresses);
      const row: WatchedPrefix = {
        campaignId: campaign.id,
        prefix,
        parentRange: range,
        regionId: choice.regionId,
        origin: prefix === range ? 'published' : 'discovered',
        firstSeenAt: prev?.firstSeenAt ?? at,
        lastSeenAt: at,
        active: true,
      };
      await ctx.repos.watchedPrefixes.upsert(row);
      if (prev?.regionId !== row.regionId) {
        ctx.log.info('bgp: prefix region mapped', { prefix, regionId: row.regionId, evidence: choice.evidence });
      }
    }
    report.discovered += discovered.length;
    report.deactivated += await ctx.repos.watchedPrefixes.deactivateMissing(campaign.id, range, discovered, at);
  }
  ctx.log.info('bgp: watch list refreshed', { campaignId: campaign.id, ...report, failed: report.failed.length });
  return report;
}

/* ---------- origin scan: prefixes the campaign ASNs announce anywhere ---------- */

/**
 * The region ASNs to scan on this tick: `perTick` of them, rotating through every enabled
 * region's ASN one baseline period at a time, so each is scanned once every
 * ceil(n / perTick) baseline periods.
 */
export function originScanAsns(regions: readonly Pick<Region, 'asn' | 'enabled'>[], tick: Date, perTick: number, baselineMinutes: number): number[] {
  const asns = [...new Set(regions.filter((r) => r.enabled).map((r) => r.asn))].sort((a, b) => a - b);
  if (perTick <= 0 || asns.length === 0) return [];
  const round = Math.floor(tick.getTime() / 60_000 / Math.max(1, baselineMinutes));
  const start = (round * perTick) % asns.length;
  return Array.from({ length: Math.min(perTick, asns.length) }, (_, i) => asns[(start + i) % asns.length]!);
}

export interface OriginScanReport {
  asns: number[];
  added: number;
  deactivated: number;
  failed: { asn: number; error: string }[];
  rateLimitedUntil: string | null;
  calls: number;
}

/** A row the origin scan added: discovered, outside the published ranges, its own parent. */
export const isOriginScanRow = (w: Pick<WatchedPrefix, 'origin' | 'parentRange' | 'prefix'>) => w.origin === 'discovered' && w.parentRange === w.prefix;

/**
 * Looks up the prefixes each given campaign ASN originates and watches any outside the
 * published ranges (up to `maxPerAsn` per ASN), so an announcement there is polled (and shows
 * on the announcements view) too. These rows are 'discovered' with themselves as parent range.
 * A scan row that no scan of this tick found, with no open sighting of a region ASN and
 * watched for over two baseline periods, is deactivated, never deleted. A failed lookup changes nothing for that ASN.
 */
export async function scanOrigins(
  ctx: ModuleContext,
  campaign: Campaign,
  regions: readonly Region[],
  existing: readonly WatchedPrefix[],
  asns: readonly number[],
  now: Date,
  maxPerAsn: number,
  baselineMinutes: number,
): Promise<OriginScanReport> {
  const provider = ctx.providers.bgpPoll;
  const report: OriginScanReport = { asns: [...asns], added: 0, deactivated: 0, failed: [], rateLimitedUntil: null, calls: 0 };
  if (!provider?.prefixesOriginatedBy || asns.length === 0) return report;

  const at = now.toISOString();
  const byPrefix = new Map(existing.map((w) => [w.prefix, w]));
  const ranges = [...new Set(campaign.publishedRanges.map((r) => r.prefix))];
  /** Inside a published range: the watch-list refresh owns it. */
  const inPublished = (p: string) => ranges.some((r) => within(p, r));
  const campaignAsns = new Set(regions.map((r) => r.asn));
  const foundThisTick = new Set<string>();
  const scanned: number[] = [];

  for (const asn of asns) {
    let announced: string[];
    try {
      report.calls += 1;
      announced = await provider.prefixesOriginatedBy(asn);
    } catch (e) {
      if (e instanceof RateLimitedError) {
        report.rateLimitedUntil = e.retryAt ?? new Date(now.getTime() + 2 * 60_000).toISOString();
        break;
      }
      report.failed.push({ asn, error: String(e) });
      ctx.log.warn('bgp: origin scan failed', { asn, error: String(e) });
      continue;
    }
    scanned.push(asn);
    const region = regionByAsn([asn], regions);
    const outside = announced.filter((p) => !inPublished(p));
    const found = outside.slice(0, maxPerAsn);
    if (outside.length > found.length) ctx.log.warn('bgp: origin scan prefixes over the cap', { asn, outside: outside.length, kept: found.length });
    for (const prefix of found) {
      foundThisTick.add(prefix);
      const prev = byPrefix.get(prefix);
      if (prev && prev.active && isOriginScanRow(prev)) continue; // already watched; nothing to write
      ctx.log.info('bgp: origin scan found a prefix', { asn, prefix, regionId: region.regionId });
      report.added += 1;
      await ctx.repos.watchedPrefixes.upsert({
        campaignId: campaign.id,
        prefix,
        parentRange: prefix,
        regionId: prev?.regionId ?? region.regionId,
        origin: 'discovered',
        firstSeenAt: prev?.firstSeenAt ?? at,
        lastSeenAt: at,
        active: true,
      });
    }
  }
  // Scan rows nobody originates any more: not found by this tick's scans, no open sighting of a
  // region ASN (one query for all of them), and watched long enough to have been polled.
  // Only after at least one scan answered.
  const candidates = scanned.length > 0 ? existing.filter((w) => w.active && isOriginScanRow(w) && !foundThisTick.has(w.prefix)) : [];
  if (candidates.length > 0) {
    const open = new Set((await ctx.repos.asnSightings.list([...campaignAsns], 2000)).filter((s) => s.goneAt === null).map((s) => s.prefix));
    const polledBy = now.getTime() - 2 * baselineMinutes * 60_000;
    for (const w of candidates) {
      if (open.has(w.prefix) || Date.parse(w.firstSeenAt) > polledBy) continue;
      report.deactivated += await ctx.repos.watchedPrefixes.deactivateMissing(campaign.id, w.prefix, [], at);
    }
  }
  if (report.calls > 0) ctx.log.info('bgp: origin scan', { campaignId: campaign.id, ...report, failed: report.failed.length });
  return report;
}
