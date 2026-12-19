import type { Detector, DetectorEventType, DetectorInput, EventDraft, Settings } from '@routemon/contracts';
import { asPathShift } from './as-path-shift';
import { ipPathShift } from './ip-path-shift';
import { latency } from './latency';
import { loss } from './loss';
import { moas } from './moas';
import { originChange } from './origin-change';
import { unreachable } from './unreachable';

/**
 * Every rule this module knows, in evaluation order. Order matters only for same-instant
 * events: ORIGIN_CHANGE before MOAS, so an incident anchors on the origin change.
 * Which rules run is data: settings key detect.active_rules.
 */
export const RULES: readonly Detector[] = [originChange, moas, asPathShift, ipPathShift, loss, latency, unreachable];

export const ruleFor = (type: DetectorEventType) => RULES.find((r) => r.type === type) ?? null;

export function activeRules(settings: Pick<Settings, 'detect.active_rules'>, rules: readonly Detector[] = RULES): Detector[] {
  const active = new Set<string>(settings['detect.active_rules']);
  return rules.filter((r) => active.has(r.type));
}

/** Runs every active rule that accepts the input kind. */
export function evaluate(input: DetectorInput, settings: Settings, rules: readonly Detector[] = activeRules(settings)): EventDraft[] {
  return rules.filter((r) => r.accepts.includes(input.kind)).flatMap((r) => r.evaluate(input, settings));
}
