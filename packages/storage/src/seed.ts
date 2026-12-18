import { planSeed, type Repositories, type SeedPlan } from '@routemon/contracts';

export interface SeedOptions {
  /** fill (default): insert missing rows only, never overwrite. force: also update campaign and region rows. */
  mode?: 'fill' | 'force';
  /** Timestamp recorded on new rows. */
  now: string;
  /** Recorded as updated_by on settings. */
  by?: string;
}

export interface SeedReport {
  campaign: { created: boolean };
  regions: { created: number; existing: number };
  sources: { created: number; existing: number };
  targets: { created: number; existing: number };
  settings: { created: number; existing: number };
}

type SeedRepos = Pick<Repositories, 'campaigns' | 'regions' | 'sources' | 'targets' | 'settings'>;

/**
 * Loads a campaign seed file (e.g. seed/campaign-1.json) through the repositories. Idempotent:
 * in fill mode a second run changes nothing and admin edits are never overwritten.
 */
export async function loadSeed(repos: SeedRepos, input: unknown, options: SeedOptions): Promise<SeedReport> {
  const plan: SeedPlan = planSeed(input, options.now);
  const by = options.by ?? 'seed';
  const tally = () => ({ created: 0, existing: 0 });
  const report: SeedReport = { campaign: { created: false }, regions: tally(), sources: tally(), targets: tally(), settings: tally() };
  const count = (t: { created: number; existing: number }, created: boolean) => {
    if (created) t.created += 1;
    else t.existing += 1;
  };

  if (options.mode === 'force') {
    const existed = await repos.campaigns.get(plan.campaign.id);
    await repos.campaigns.upsert(existed ? { ...plan.campaign, createdAt: existed.createdAt } : plan.campaign);
    report.campaign.created = existed === null;
    for (const r of plan.regions) {
      count(report.regions, (await repos.regions.get(r.id)) === null);
      await repos.regions.upsert(r);
    }
  } else {
    report.campaign.created = (await repos.campaigns.insertIfAbsent(plan.campaign)).created;
    for (const r of plan.regions) count(report.regions, (await repos.regions.insertIfAbsent(r)).created);
  }

  // Primary slots first so fallback rows can reference them.
  const ordered = [...plan.sources].sort((a, b) => Number(a.fallbackFor !== null) - Number(b.fallbackFor !== null));
  for (const s of ordered) count(report.sources, (await repos.sources.insertIfAbsent(s)).created);
  for (const t of plan.targets) count(report.targets, (await repos.targets.insertIfAbsent(t)).created);
  for (const [key, value] of Object.entries(plan.settings)) {
    count(report.settings, (await repos.settings.insertIfAbsent(key, value, by, options.now)).created);
  }
  return report;
}
