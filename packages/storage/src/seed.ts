import { planSeed, type Repositories, type SeedPlan } from '@routemon/contracts';

export interface SeedOptions {
  /**
   * fill (default): insert missing rows only, never overwrite.
   * force: also update the campaign row and the region rows from the file.
   * In both modes regions, sources and targets are inserted only on the campaign's first seed
   * (no seed_runs marker yet), so rows an admin deleted are never brought back. To restore a
   * deleted target, add it again in the admin portal.
   */
  mode?: 'fill' | 'force';
  /** Timestamp recorded on new rows. */
  now: string;
  /** Recorded as updated_by on settings. */
  by?: string;
}

export interface SeedReport {
  campaign: { created: boolean };
  /** seeded: first run for this campaign; skipped: a seed_runs marker existed, child rows untouched. */
  childRows: 'seeded' | 'skipped';
  regions: { created: number; existing: number };
  sources: { created: number; existing: number };
  targets: { created: number; existing: number };
  settings: { created: number; existing: number };
}

type SeedRepos = Pick<Repositories, 'campaigns' | 'regions' | 'sources' | 'targets' | 'settings' | 'seedRuns'>;

/**
 * Loads a campaign seed file (e.g. seed/campaign-1.json) through the repositories.
 *
 * - The campaign row is inserted if missing (force mode: updated).
 * - Regions, sources and targets are inserted only while the campaign has no seed_runs marker;
 *   the marker is written last, so an interrupted first run completes on the next run.
 *   Force mode also updates existing region rows, but never re-inserts deleted rows.
 * - Settings are filled on every run (missing keys only, never overwritten). They cannot be
 *   deleted through the API, and new default keys must reach existing deployments.
 */
export async function loadSeed(repos: SeedRepos, input: unknown, options: SeedOptions): Promise<SeedReport> {
  const plan: SeedPlan = planSeed(input, options.now);
  const mode = options.mode ?? 'fill';
  const by = options.by ?? 'seed';
  const tally = () => ({ created: 0, existing: 0 });
  const marker = await repos.seedRuns.get(plan.campaign.id);
  const report: SeedReport = {
    campaign: { created: false },
    childRows: marker ? 'skipped' : 'seeded',
    regions: tally(),
    sources: tally(),
    targets: tally(),
    settings: tally(),
  };
  const count = (t: { created: number; existing: number }, created: boolean) => {
    if (created) t.created += 1;
    else t.existing += 1;
  };

  if (mode === 'force') {
    const existed = await repos.campaigns.get(plan.campaign.id);
    await repos.campaigns.upsert(existed ? { ...plan.campaign, createdAt: existed.createdAt } : plan.campaign);
    report.campaign.created = existed === null;
    for (const r of plan.regions) {
      const exists = (await repos.regions.get(r.id)) !== null;
      if (exists) await repos.regions.upsert(r);
      else if (!marker) await repos.regions.insertIfAbsent(r);
      else continue;
      count(report.regions, !exists);
    }
  } else {
    report.campaign.created = (await repos.campaigns.insertIfAbsent(plan.campaign)).created;
    if (!marker) for (const r of plan.regions) count(report.regions, (await repos.regions.insertIfAbsent(r)).created);
  }

  if (!marker) {
    // Primary slots first so fallback rows can reference them.
    const ordered = [...plan.sources].sort((a, b) => Number(a.fallbackFor !== null) - Number(b.fallbackFor !== null));
    for (const s of ordered) count(report.sources, (await repos.sources.insertIfAbsent(s)).created);
    for (const t of plan.targets) count(report.targets, (await repos.targets.insertIfAbsent(t)).created);
  }
  for (const [key, value] of Object.entries(plan.settings)) {
    count(report.settings, (await repos.settings.insertIfAbsent(key, value, by, options.now)).created);
  }
  if (!marker) await repos.seedRuns.record({ campaignId: plan.campaign.id, appliedAt: options.now, mode });
  return report;
}
