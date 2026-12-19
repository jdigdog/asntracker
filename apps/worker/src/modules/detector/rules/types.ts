import {
  EVENT_SEVERITY,
  type BgpDetectorInput,
  type DetectorEventType,
  type DetectorInput,
  type EventDraft,
  type EventRef,
  type Json,
  type Sample,
  type SampleDetectorInput,
  type Settings,
} from '@routemon/contracts';
import { lossThreshold, rttThreshold } from '../baseline';

/**
 * Facts a sample rule needs beyond the contract's SampleDetectorInput. The consumer fills
 * them in; a plain SampleDetectorInput reads as "no previous sample, nothing seen before".
 * See the contract request in the pull request for moving these into DetectorInput.
 */
export interface SampleFacts {
  /** The previous sample of the same pair (any status), for onset checks. */
  previousSample: Sample | null;
  /** as_hash values already raised as AS_PATH_SHIFT for this pair and epoch, before this sample. */
  seenAsHashes: readonly string[];
  /** ip_hash values already raised as IP_PATH_SHIFT for this pair and epoch, before this sample. */
  seenIpHashes: readonly string[];
}

export type SampleRuleInput = SampleDetectorInput & Partial<SampleFacts>;

export function sampleFacts(input: SampleRuleInput): SampleFacts {
  return {
    previousSample: input.previousSample ?? null,
    seenAsHashes: input.seenAsHashes ?? [],
    seenIpHashes: input.seenIpHashes ?? [],
  };
}

export const isSampleInput = (input: DetectorInput): input is SampleRuleInput => input.kind === 'sample';
export const isBgpInput = (input: DetectorInput): input is BgpDetectorInput => input.kind === 'bgp';

/**
 * True when rules may look at this sample at all: a complete result for a target that is
 * past learning. probe_offline, unresolved_target and failed samples are never loss and never
 * unreachable.
 */
export function evaluable(input: SampleRuleInput): boolean {
  return input.sample.status === 'ok' && input.target.state === 'active';
}

/** Facts stored on every data-plane event; the incident summary is built from them. */
export function sampleDetail(input: SampleRuleInput, settings: Settings, extra: Record<string, Json> = {}): Record<string, Json> {
  const s = input.sample;
  return {
    sampleId: s.id,
    mode: s.mode,
    reached: s.reached,
    lossPct: s.lossPct,
    rttAvgMs: s.rttAvgMs,
    lossThresholdPct: lossThreshold(input.baseline, settings),
    rttThresholdMs: rttThreshold(input.baseline, settings),
    baselineEpoch: input.baseline?.epoch ?? null,
    ...extra,
  };
}

export function sampleDraft(
  type: DetectorEventType,
  version: number,
  input: SampleRuleInput,
  settings: Settings,
  refs: { before: EventRef | null; after: EventRef | null },
  extra: Record<string, Json> = {},
): EventDraft {
  const s = input.sample;
  return {
    type,
    severity: EVENT_SEVERITY[type],
    regionId: s.regionId,
    sourceId: s.sourceId,
    targetId: s.targetId,
    prefix: null,
    occurredAt: s.measuredAt,
    before: refs.before,
    after: refs.after,
    detail: sampleDetail(input, settings, extra),
    ruleVersion: version,
  };
}

export const sampleRef = (s: Pick<Sample, 'id'>): EventRef => ({ kind: 'sample', id: s.id });

export const baselineRef = (input: SampleDetectorInput): EventRef | null =>
  input.baseline ? { kind: 'baseline', id: `${input.baseline.sourceId}|${input.baseline.targetId}|${input.baseline.epoch}` } : null;

/** True when the previous sample was a complete result matching `pred`. */
export function previousWas(input: SampleRuleInput, pred: (s: Sample) => boolean): boolean {
  const prev = sampleFacts(input).previousSample;
  return prev !== null && prev.status === 'ok' && pred(prev);
}
