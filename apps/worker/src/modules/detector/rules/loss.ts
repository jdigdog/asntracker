import type { Detector, DetectorInput, EventDraft, Sample, Settings } from '@routemon/contracts';
import { lossThreshold } from '../baseline';
import { baselineRef, evaluable, isSampleInput, previousWas, sampleDraft, sampleRef } from './types';

const VERSION = 1;

/** True when a reached sample's loss is above the threshold. */
export const lossy = (s: Sample, threshold: number) => s.reached === true && s.lossPct !== null && s.lossPct > threshold;

/**
 * LOSS: loss above baseline p95 + detect.loss.p95_plus_points, at onset (the previous sample of
 * the pair was not above it).
 * - Sample loss is the final hop's loss. Silent hops before the target are an unresolved
 *   segment and never count.
 * - Not raised when the target was not reached: that is UNREACHABLE.
 * - Last-hop loss that is normal for the pair sits inside the baseline p95 and does not fire.
 */
export const loss: Detector = {
  type: 'LOSS',
  version: VERSION,
  accepts: ['sample'],
  evaluate(input: DetectorInput, settings: Settings): EventDraft[] {
    if (!isSampleInput(input) || !evaluable(input)) return [];
    const threshold = lossThreshold(input.baseline, settings);
    if (threshold === null || !lossy(input.sample, threshold)) return [];
    if (previousWas(input, (p) => lossy(p, threshold))) return [];
    return [sampleDraft('LOSS', VERSION, input, settings, { before: baselineRef(input), after: sampleRef(input.sample) })];
  },
};
