import { IsoTimestamp, type ModuleContext, type Region, type Settings, type Source, type Target } from '@routemon/contracts';
import { computeBaseline } from './baseline';
import { stableHash32 } from './ids';
import { allPages } from './incidents';
import { mayLog } from './memo';
import { MINUTE_MS, lowerBound, ms, upperBound } from './time';

/**
 * Baseline upkeep, run from the cron hook. Nothing here scans history per message: each pair is
 * recomputed on its own slot, so a tick touches only a few pairs.
 *
 * - Promotion: a learning target past targets.learning_hours gets baselines for all its pairs,
 *   then becomes active. One target per tick.
 * - Daily: every pair is recomputed once a day, at the minute of day its id hashes to.
 * - Pre-freeze: in the last baseline cadence period before window watch starts, every pair of
 *   the region is recomputed once more (spread over that period), so the frozen baseline
 *   includes the last baseline round.
 * - Freeze: from window watch start until the end of settle, the region's baselines are frozen.
 *   Baselines only ever use samples measured before window watch starts.
 */

/** Optional settings key (not yet in the contract schema): loss readings before it are left out of loss baselines. */
export const LOSS_BASELINE_SINCE_KEY = 'detect.loss.baseline_since';

type JobSettings = Pick<
  Settings,
  | 'detect.baseline.min_share'
  | 'detect.baseline.min_enriched_samples'
  | 'detect.loss.p95_plus_points'
  | 'detect.latency.p95_plus_ratio'
  | 'targets.learning_hours'
  | 'cadence.baseline.mtr_minutes'
  | 'cadence.window.margin_minutes'
  | 'cadence.settle.hours'
  | 'detect.baseline.lookback_days'
>;

const DAY_MINUTES = 24 * 60;

/** Log lines per tick for pairs whose path set fell back to probe paths. */
const FALLBACK_LOG_LINES = 5;

export interface JobReport {
  promoted: string[];
  recomputed: string[];
  frozen: string[];
}

/** Start of window watch (window start minus the margin), when baselines freeze. */
export const watchStart = (r: Pick<Region, 'windowStart'>, s: Pick<Settings, 'cadence.window.margin_minutes'>) =>
  ms(r.windowStart) - s['cadence.window.margin_minutes'] * MINUTE_MS;

const settleEnd = (r: Pick<Region, 'windowEnd'>, s: Pick<Settings, 'cadence.settle.hours'>) => ms(r.windowEnd) + s['cadence.settle.hours'] * 60 * MINUTE_MS;

export const pairKey = (sourceId: string, targetId: string) => `${sourceId}|${targetId}`;

/** Slot of a pair in a cycle of n minutes. */
export const slotOf = (sourceId: string, targetId: string, n: number) => stableHash32(pairKey(sourceId, targetId)) % n;

/** Reads the optional loss cutoff. Invalid values are ignored with a warning. */
export async function readLossSince(ctx: ModuleContext): Promise<string | null> {
  const row = await ctx.repos.settings.get(LOSS_BASELINE_SINCE_KEY);
  if (!row || row.value === null) return null;
  const parsed = IsoTimestamp.safeParse(row.value);
  if (!parsed.success) {
    ctx.log.warn('detector: ignoring invalid setting', { key: LOSS_BASELINE_SINCE_KEY, value: row.value });
    return null;
  }
  return parsed.data;
}

export class BaselineJobs {
  private lossSince: Promise<string | null> | null = null;
  private readonly epochStarts = new Map<string, Promise<string | null>>();

  constructor(
    private readonly ctx: ModuleContext,
    private readonly settings: JobSettings,
    /** True when hop enrichment is on for the campaign: path sets then count enriched paths only (see computeBaseline). */
    private readonly enrichedPathsOnly: (campaignId: string) => Promise<boolean> = async () => false,
  ) {}

  /**
   * Start of the target's current epoch: the latest TARGET_CHANGED marker for it. Epoch 0
   * starts with the target. Without a marker, all samples are used (and a warning logged).
   */
  private epochStart(target: Target): Promise<string | null> {
    if (target.baselineEpoch === 0) return Promise.resolve(null);
    let p = this.epochStarts.get(target.id);
    if (!p) {
      p = allPages((page) => this.ctx.repos.events.list({ regionId: target.regionId, types: ['TARGET_CHANGED'] }, page)).then((events) => {
        const mine = events.filter((e) => e.targetId === target.id);
        if (mine.length === 0) {
          this.ctx.log.warn('detector: no TARGET_CHANGED marker for a target past epoch 0', { targetId: target.id });
          return null;
        }
        return mine.reduce((a, b) => (ms(b.occurredAt) > ms(a.occurredAt) ? b : a)).occurredAt;
      });
      this.epochStarts.set(target.id, p);
    }
    return p;
  }

  /** Recomputes one pair from its pre-window samples in the current epoch. False when it has none. */
  async recomputePair(target: Target, region: Region, sourceId: string, at: Date): Promise<boolean> {
    const repos = this.ctx.repos;
    const until = Math.min(at.getTime(), watchStart(region, this.settings) - 1);
    const since = await this.epochStart(target);
    if (since !== null && ms(since) > until) return false;
    // Reads are bounded by detect.baseline.lookback_days before the cut-off, and by the epoch start.
    const lookbackFrom = until - this.settings['detect.baseline.lookback_days'] * DAY_MINUTES * MINUTE_MS;
    const from = since === null ? lookbackFrom : Math.max(ms(since), lookbackFrom);
    const range = { from: lowerBound(from), to: upperBound(until) };
    const samples = (await allPages((p) => repos.samples.listForPair(sourceId, target.id, range, p))).filter(
      (s) => ms(s.measuredAt) <= until && ms(s.measuredAt) >= from,
    );
    if (!samples.some((s) => s.status === 'ok')) return false;
    const pathIds = [...new Set(samples.flatMap((s) => (s.pathId === null ? [] : [s.pathId])))];
    const paths = pathIds.length > 0 ? await repos.paths.getMany(pathIds) : [];
    this.lossSince ??= readLossSince(this.ctx);
    const enrichedPathsOnly = await this.enrichedPathsOnly(target.campaignId);
    const baseline = computeBaseline(
      {
        sourceId,
        targetId: target.id,
        epoch: target.baselineEpoch,
        computedAt: at.toISOString(),
        samples,
        paths: new Map(paths.map((p) => [p.id, p])),
        lossSince: await this.lossSince,
        enrichedPathsOnly,
      },
      this.settings,
    );
    if (enrichedPathsOnly && baseline.pathBasis === 'probe' && mayLog(this.ctx, 'baseline.probe_fallback', FALLBACK_LOG_LINES)) {
      this.ctx.log.warn('detector: enrichment is on but too few samples in the lookback are on enriched paths; path set built from probe paths', {
        sourceId,
        targetId: target.id,
        epoch: target.baselineEpoch,
        minEnrichedSamples: this.settings['detect.baseline.min_enriched_samples'],
      });
    }
    await repos.baselines.upsert(baseline);
    return true;
  }

  async run(at: Date): Promise<JobReport> {
    const report: JobReport = { promoted: [], recomputed: [], frozen: [] };
    const t = at.getTime();
    const minute = Math.floor(t / MINUTE_MS);
    const period = this.settings['cadence.baseline.mtr_minutes'];

    for (const campaign of await this.ctx.repos.campaigns.list()) {
      const regions = new Map((await this.ctx.repos.regions.listByCampaign(campaign.id)).map((r) => [r.id, r]));
      const targets = (await allPages((p) => this.ctx.repos.targets.list({ campaignId: campaign.id }, p))).filter((x) => x.state !== 'retired');
      let sources: Source[] | null = null;
      const sourcesList = async () => (sources ??= (await this.ctx.repos.sources.list(campaign.id)).filter((s) => s.enabled));

      // Freeze from window watch start to the end of settle.
      for (const region of regions.values()) {
        if (t < watchStart(region, this.settings) || t > settleEnd(region, this.settings)) continue;
        const ids = targets.filter((x) => x.regionId === region.id).map((x) => x.id);
        if (ids.length > 0 && (await this.ctx.repos.baselines.freeze(ids)) > 0) report.frozen.push(region.id);
      }

      // Promotion: one learning target per tick, oldest first.
      const learningMs = this.settings['targets.learning_hours'] * 60 * MINUTE_MS;
      const due = targets
        .filter((x) => x.state === 'learning' && x.enabled && ms(x.stateChangedAt) + learningMs <= t)
        .sort((a, b) => ms(a.stateChangedAt) - ms(b.stateChangedAt) || a.id.localeCompare(b.id))[0];
      if (due) {
        const region = regions.get(due.regionId);
        if (region) {
          for (const s of await sourcesList()) if (await this.recomputePair(due, region, s.id, at)) report.recomputed.push(pairKey(s.id, due.id));
        }
        await this.ctx.repos.targets.setState(due.id, 'active', at.toISOString());
        report.promoted.push(due.id);
      }

      // Daily and pre-freeze recomputes for active targets whose baselines are not frozen yet.
      for (const target of targets) {
        if (target.state !== 'active' || target.id === due?.id) continue;
        const region = regions.get(target.regionId);
        if (!region) continue;
        const freezeAt = watchStart(region, this.settings);
        if (t >= freezeAt) continue;
        const preFreeze = t >= freezeAt - period * MINUTE_MS;
        for (const s of await sourcesList()) {
          const daily = slotOf(s.id, target.id, DAY_MINUTES) === minute % DAY_MINUTES;
          const last = preFreeze && slotOf(s.id, target.id, period) === minute % period;
          if ((daily || last) && (await this.recomputePair(target, region, s.id, at))) report.recomputed.push(pairKey(s.id, target.id));
        }
      }
    }
    return report;
  }
}
