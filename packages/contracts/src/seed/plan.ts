import type { Json } from '../common';
import type { Campaign } from '../domain/campaign';
import type { Region } from '../domain/region';
import { SettingsSchema, type Settings } from '../domain/settings';
import type { Source } from '../domain/source';
import type { Target } from '../domain/target';
import defaultsJson from '../settings-defaults.json';
import { SeedFile, SettingsDefaultsFile } from './schema';

/** Rows derived from a seed file. Pure: the same file and time give the same rows. */
export interface SeedPlan {
  campaign: Campaign;
  regions: Region[];
  targets: Target[];
  sources: Source[];
  /** Merged settings: defaults first, then the seed file's own values. */
  settings: Record<string, Json>;
}

const slug = (s: string) =>
  s
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');

export const regionId = (campaignId: string, cloudRegion: string) => `${campaignId}:${cloudRegion}`;
export const targetId = (campaignId: string, host: string, protocol: string, port: number | null) =>
  `${campaignId}:${host.toLowerCase()}:${protocol.toLowerCase()}:${port ?? 'none'}`;
export const primarySourceId = (campaignId: string, metro: string) => `${campaignId}:src:${slug(metro)}`;
export const fallbackSourceId = (campaignId: string, metro: string, primaryMetro: string) =>
  `${campaignId}:src:${slug(metro)}:for:${slug(primaryMetro)}`;

/** The settings defaults shipped with contracts. */
export function settingsDefaults(): Record<string, Json> {
  return SettingsDefaultsFile.parse(defaultsJson).settings as Record<string, Json>;
}

/** Validate merged settings against the known-keys schema. Throws listing every problem. */
export function validateSettings(values: Record<string, unknown>): Settings {
  return SettingsSchema.parse(values);
}

export function planSeed(input: unknown, now: string): SeedPlan {
  const seed = SeedFile.parse(input);
  const c = seed.campaign;

  const campaign: Campaign = {
    id: c.id,
    name: c.name,
    publishedRanges: c.published_ranges.map((r) => ({ scope: r.scope, prefix: r.prefix })),
    excludedSourceAsns: [...c.excluded_source_asns],
    defaultProbe: { ...c.default_probe },
    notes: [...(seed._notes ?? [])],
    createdAt: now,
  };

  const regions: Region[] = [];
  const targets: Target[] = [];
  const sources = new Map<string, Source>();

  for (const r of seed.regions) {
    if (r.window_end <= r.window_start) throw new Error(`seed: window_end before window_start for ${r.aws_region}`);
    const rid = regionId(c.id, r.aws_region);
    regions.push({
      id: rid,
      campaignId: c.id,
      name: r.name,
      awsRegion: r.aws_region,
      asn: r.asn,
      windowStart: r.window_start,
      windowEnd: r.window_end,
      enabled: true,
    });

    if (r.target) {
      targets.push({
        id: targetId(c.id, r.target, c.default_probe.protocol, c.default_probe.port),
        campaignId: c.id,
        regionId: rid,
        host: r.target.toLowerCase(),
        probeType: c.default_probe.type,
        protocol: c.default_probe.protocol,
        port: c.default_probe.port,
        enabled: true,
        state: 'learning',
        label: r.name,
        notes: null,
        overrideReason: null,
        baselineEpoch: 0,
        stateChangedAt: now,
        createdAt: now,
        updatedAt: now,
      });
    }

    const [primary, ...fallbacks] = r.source_metro as [string, ...string[]];
    const pid = primarySourceId(c.id, primary);
    if (!sources.has(pid)) {
      sources.set(pid, source(pid, c.id, primary, null, 0, rid));
    }
    fallbacks.forEach((metro, i) => {
      const fid = fallbackSourceId(c.id, metro, primary);
      if (!sources.has(fid)) sources.set(fid, source(fid, c.id, metro, pid, i + 1, rid));
    });
  }

  const settings: Record<string, Json> = { ...settingsDefaults(), ...(seed.settings as Record<string, Json>) };
  validateSettings(settings);

  return { campaign, regions, targets, sources: [...sources.values()], settings };
}

function source(id: string, campaignId: string, metro: string, fallbackFor: string | null, rank: number, regionId: string): Source {
  return {
    id,
    campaignId,
    metro,
    country: null,
    asn: null,
    networkName: null,
    type: null,
    fallbackFor,
    rank,
    regionId,
    enabled: true,
    lastProbe: null,
  };
}
