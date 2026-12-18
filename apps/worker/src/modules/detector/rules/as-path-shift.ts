import { collapsedAsPath, type Detector, type DetectorInput, type EventDraft, type Settings } from '@routemon/contracts';
import { inBaseline } from '../baseline';
import { unresolvedSegments } from '../segments';
import { evaluable, isSampleInput, sampleDraft, sampleFacts } from './types';

const VERSION = 1;

/**
 * AS_PATH_SHIFT: the sample reached the target on an as_hash outside the baseline set that was
 * not raised before for the pair in this epoch. Onset only, so ECMP alternation between
 * baseline paths, and alternation between already-raised paths, never fires.
 */
export const asPathShift: Detector = {
  type: 'AS_PATH_SHIFT',
  version: VERSION,
  accepts: ['sample'],
  evaluate(input: DetectorInput, settings: Settings): EventDraft[] {
    if (!isSampleInput(input) || !evaluable(input)) return [];
    const { sample, path, baseline, previousPath } = input;
    if (sample.reached !== true || path === null || path.asHash === null) return [];
    // No path baseline yet (no reached sample with a known AS path): nothing to compare with.
    if (baseline === null || baseline.asHashes.length === 0) return [];
    if (inBaseline(baseline, path.asHash)) return [];
    if (sampleFacts(input).seenAsHashes.includes(path.asHash)) return [];
    return [
      sampleDraft(
        'AS_PATH_SHIFT',
        VERSION,
        input,
        settings,
        { before: previousPath ? { kind: 'path', id: previousPath.id } : null, after: { kind: 'path', id: path.id } },
        {
          asHash: path.asHash,
          asPath: collapsedAsPath(path.hops),
          previousAsHash: previousPath?.asHash ?? null,
          previousAsPath: previousPath ? collapsedAsPath(previousPath.hops) : null,
          baselineAsHashes: baseline.asHashes.map((h) => h.hash),
          unresolvedSegments: unresolvedSegments(path.hops).map((s) => ({ ...s })),
        },
      ),
    ];
  },
};
