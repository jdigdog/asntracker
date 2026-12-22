import type { Baseline, BaselinePathBasis, Path, Sample, Settings } from '@routemon/contracts';

/**
 * Pure baseline arithmetic. The cron jobs in baseline-jobs.ts decide when to run it and which
 * samples it sees (pre-window only, current epoch only).
 */

export type BaselineSettings = Pick<
  Settings,
  'detect.baseline.min_share' | 'detect.baseline.min_enriched_samples' | 'detect.loss.p95_plus_points' | 'detect.latency.p95_plus_ratio'
>;

/** Nearest-rank percentile (always a value that was observed). Null for no values. */
export function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[Math.min(rank, sorted.length) - 1]!;
}

export interface BaselineInput {
  sourceId: string;
  targetId: string;
  epoch: number;
  computedAt: string;
  /** Pre-window samples of the pair in the epoch. */
  samples: readonly Sample[];
  /** Paths of those samples, by id. */
  paths: ReadonlyMap<number, Pick<Path, 'asHash' | 'enrichedAt'>>;
  /**
   * True when hop enrichment is on: only samples whose path is enriched count for the path set.
   * A sample whose enrichment was skipped (lookup failure, budget spent) or that predates
   * enrichment points at a probe path, whose hop ASNs come from the probe, not the lookup. Its
   * as_hash can never match an enriched path, so counting it only dilutes the enriched hashes'
   * shares towards detect.baseline.min_share (and later raises false AS_PATH_SHIFTs).
   * While fewer than detect.baseline.min_enriched_samples reached samples in the input are on
   * enriched paths, the probe paths are counted instead (pathBasis 'probe'): a handful of
   * enriched samples (enrichment just switched on, or most lookups failing) is too few to
   * stand for the pair's ECMP spread, and an ECMP path missing from the set would raise false
   * AS_PATH_SHIFTs. AS_PATH_SHIFT is never left without a path set.
   */
  enrichedPathsOnly: boolean;
  /**
   * Samples measured before this instant are left out of the loss percentiles (but still
   * count for paths and RTT). Used to drop coarse early loss readings. Null keeps all.
   */
  lossSince: string | null;
}

/**
 * Baseline of one source-target pair.
 * - Paths: share of each as_hash among reached samples with a known as_hash (and, with
 *   enrichedPathsOnly, an enriched path, unless too few are: see BaselineInput.enrichedPathsOnly);
 *   kept when the share is at least detect.baseline.min_share. Several ECMP paths can all
 *   qualify. pathBasis is 'enriched' when enriched paths were counted, else 'probe'.
 * - Loss and RTT percentiles: reached samples only. An unreached sample is UNREACHABLE's
 *   business, and silent hops never contribute (sample loss is the final hop's loss).
 */
export function computeBaseline(input: BaselineInput, settings: BaselineSettings): Baseline {
  const ok = input.samples.filter((s) => s.status === 'ok');
  const reached = ok.filter((s) => s.reached === true);

  const withAsHash = reached.flatMap((s) => {
    const path = s.pathId === null ? undefined : input.paths.get(s.pathId);
    return path && path.asHash !== null ? [{ asHash: path.asHash, enriched: path.enrichedAt !== null }] : [];
  });
  // With enrichment on, enriched paths only, once there are enough of them; until then
  // (enrichment just switched on, or most lookups failing) the probe paths, so the pair keeps a
  // path set that covers its ECMP spread. pathBasis records which, for the consumer.
  const enriched = input.enrichedPathsOnly ? withAsHash.filter((p) => p.enriched) : [];
  const pathBasis: BaselinePathBasis = enriched.length >= settings['detect.baseline.min_enriched_samples'] ? 'enriched' : 'probe';
  const counted = pathBasis === 'enriched' ? enriched : withAsHash;

  const counts = new Map<string, number>();
  for (const p of counted) counts.set(p.asHash, (counts.get(p.asHash) ?? 0) + 1);
  const withHash = counted.length;
  const minShare = settings['detect.baseline.min_share'];
  const asHashes = [...counts.entries()]
    .map(([hash, n]) => ({ hash, share: round(n / withHash, 6) }))
    .filter((h) => h.share >= minShare)
    .sort((a, b) => b.share - a.share || a.hash.localeCompare(b.hash));

  const lossSince = input.lossSince === null ? null : Date.parse(input.lossSince);
  const loss = reached
    .filter((s) => lossSince === null || Date.parse(s.measuredAt) >= lossSince)
    .flatMap((s) => (s.lossPct === null ? [] : [s.lossPct]));
  const rtt = reached.flatMap((s) => (s.rttAvgMs === null ? [] : [s.rttAvgMs]));

  return {
    sourceId: input.sourceId,
    targetId: input.targetId,
    epoch: input.epoch,
    computedAt: input.computedAt,
    frozen: false,
    asHashes,
    pathBasis,
    lossPct: { p50: percentile(loss, 50), p95: percentile(loss, 95) },
    rttMs: { p50: percentile(rtt, 50), p95: percentile(rtt, 95) },
    sampleCount: ok.length,
  };
}

/** Loss above this (percentage points) is LOSS. Null without a loss baseline. */
export function lossThreshold(baseline: Baseline | null, settings: BaselineSettings): number | null {
  const p95 = baseline?.lossPct.p95 ?? null;
  return p95 === null ? null : round(p95 + settings['detect.loss.p95_plus_points'], 6);
}

/** Average RTT above this (ms) is LATENCY. Null without an RTT baseline. */
export function rttThreshold(baseline: Baseline | null, settings: BaselineSettings): number | null {
  const p95 = baseline?.rttMs.p95 ?? null;
  return p95 === null ? null : round(p95 * (1 + settings['detect.latency.p95_plus_ratio']), 6);
}

/** True when the as_hash is one of the baseline's normal paths. */
export const inBaseline = (baseline: Baseline, asHash: string) => baseline.asHashes.some((h) => h.hash === asHash);

function round(x: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(x * f) / f;
}
