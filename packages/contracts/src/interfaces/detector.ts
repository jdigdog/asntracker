import type { Asn } from '../common';
import type { Baseline } from '../domain/baseline';
import type { BgpState } from '../domain/bgp';
import type { EventDraft, EventType } from '../domain/event';
import type { Path } from '../domain/path';
import type { Sample } from '../domain/sample';
import type { Settings } from '../domain/settings';
import type { Target } from '../domain/target';

export interface SampleDetectorInput {
  kind: 'sample';
  sample: Sample;
  path: Path | null;
  /** Null while no baseline exists; rules must then raise nothing path- or threshold-based. */
  baseline: Baseline | null;
  target: Target;
  /** Path of the previous sample for the same pair, if any. */
  previousPath: Path | null;
}

export interface BgpDetectorInput {
  kind: 'bgp';
  state: BgpState;
  previous: BgpState | null;
  campaignAsns: Asn[];
}

export type DetectorInput = SampleDetectorInput | BgpDetectorInput;

/** A deterministic rule. Pure: no I/O, no clock, no randomness. */
export interface Detector {
  readonly type: EventType;
  /** Bump when the rule's behaviour changes; stored on every event. */
  readonly version: number;
  readonly accepts: readonly DetectorInput['kind'][];
  evaluate(input: DetectorInput, settings: Settings): EventDraft[];
}
