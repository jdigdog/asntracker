import type { Baseline, Path, Sample, Settings } from '@routemon/contracts';

/**
 * Pure baseline arithmetic. The cron jobs in baseline-jobs.ts decide when to run it and which
 * samples it sees (pre-window only, current epoch only).
 */

export type BaselineSettings = Pick<Settings, 'detect.baseline.min_share' | 'detect.loss.p95_plus_points' | 'detect.latency.p95_plus_ratio'>;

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
 *   enrichedPathsOnly, an enriched path); kept when the share is at least
 *   detect.baseline.min_share. Several ECMP paths can all qualify.
 * - Loss and RTT percentiles: reached samples only. An unreached sample is UNREACHABLE's
 *   business, and silent hops never contribute (sample loss is the final hop's loss).
 */
export function computeBaseline(input: BaselineInput, settings: BaselineSettings): Baseline {
  const ok = input.samples.filter((s) => s.status === 'ok');
  const reached = ok.filter((s) => s.reached === true);

  const counts = new Map<string, number>();
  let withHash = 0;
  for (const s of reached) {
    const path = s.pathId === null ? undefined : input.paths.get(s.pathId);
    if (!path || path.asHash === null) continue;
    if (input.enrichedPathsOnly && path.enrichedAt === null) continue;
    const hash = path.asHash;
    withHash += 1;
    counts.set(hash, (counts.get(hash) ?? 0) + 1);
  }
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
