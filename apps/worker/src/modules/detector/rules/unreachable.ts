import type { Detector, DetectorInput, EventDraft, Settings } from '@routemon/contracts';
import { evaluable, isSampleInput, previousWas, sampleDraft, sampleFacts, sampleRef } from './types';

const VERSION = 1;

/**
 * UNREACHABLE: a complete result that did not reach the target, when the previous complete
 * result did (or there is none). Needs no baseline. Probe failures are not results and never
 * count as unreachable.
 */
export const unreachable: Detector = {
  type: 'UNREACHABLE',
  version: VERSION,
  accepts: ['sample'],
  evaluate(input: DetectorInput, settings: Settings): EventDraft[] {
    if (!isSampleInput(input) || !evaluable(input)) return [];
    if (input.sample.reached !== false) return [];
    if (previousWas(input, (p) => p.reached === false)) return [];
    const prev = sampleFacts(input).previousSample;
    return [
      sampleDraft('UNREACHABLE', VERSION, input, settings, {
        before: prev ? sampleRef(prev) : null,
        after: sampleRef(input.sample),
      }),
    ];
  },
};
