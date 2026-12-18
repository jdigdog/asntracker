import type { Detector, DetectorInput, EventDraft, Sample, Settings } from '@routemon/contracts';
import { rttThreshold } from '../baseline';
import { baselineRef, evaluable, isSampleInput, previousWas, sampleDraft, sampleRef } from './types';

const VERSION = 1;

export const slow = (s: Sample, threshold: number) => s.reached === true && s.rttAvgMs !== null && s.rttAvgMs > threshold;

/**
 * LATENCY: average RTT above baseline p95 x (1 + detect.latency.p95_plus_ratio), at onset.
 * Reached samples only.
 */
export const latency: Detector = {
  type: 'LATENCY',
  version: VERSION,
  accepts: ['sample'],
  evaluate(input: DetectorInput, settings: Settings): EventDraft[] {
    if (!isSampleInput(input) || !evaluable(input)) return [];
    const threshold = rttThreshold(input.baseline, settings);
    if (threshold === null || !slow(input.sample, threshold)) return [];
    if (previousWas(input, (p) => slow(p, threshold))) return [];
    return [sampleDraft('LATENCY', VERSION, input, settings, { before: baselineRef(input), after: sampleRef(input.sample) })];
  },
};
