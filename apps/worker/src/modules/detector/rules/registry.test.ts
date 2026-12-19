import { DETECTOR_EVENT_TYPES } from '@routemon/contracts';
import { describe, expect, it } from 'vitest';
import { TEST_SETTINGS, bgpState, sample, sampleInput, unreachedSample } from '../testing';
import { RULES, activeRules, evaluate } from './registry';

describe('rule registry', () => {
  it('has one rule per detector event type, each with a version', () => {
    expect(RULES.map((r) => r.type).sort()).toEqual([...DETECTOR_EVENT_TYPES].sort());
    for (const r of RULES) expect(r.version).toBeGreaterThanOrEqual(1);
  });

  it('runs only the rules listed in detect.active_rules', () => {
    const input = sampleInput({ sample: unreachedSample(), previousSample: sample() });
    expect(evaluate(input, TEST_SETTINGS).map((d) => d.type)).toEqual(['UNREACHABLE']);
    const without = { ...TEST_SETTINGS, 'detect.active_rules': TEST_SETTINGS['detect.active_rules'].filter((t) => t !== 'UNREACHABLE') };
    expect(activeRules(without).map((r) => r.type)).not.toContain('UNREACHABLE');
    expect(evaluate(input, without)).toEqual([]);
    expect(activeRules({ 'detect.active_rules': [] })).toEqual([]);
  });

  it('evaluates ORIGIN_CHANGE before MOAS for the same state', () => {
    const prev = bgpState([{ asn: 64496, peerShare: 1 }]);
    const state = bgpState([{ asn: 64500, peerShare: 0.6 }, { asn: 64496, peerShare: 0.4 }]);
    expect(evaluate({ kind: 'bgp', state, previous: prev, campaignAsns: [64500] }, TEST_SETTINGS).map((d) => d.type)).toEqual(['ORIGIN_CHANGE', 'MOAS']);
  });

  it('every rule is pure: the same input gives the same output', () => {
    const input = sampleInput({ sample: unreachedSample(), previousSample: sample() });
    expect(evaluate(input, TEST_SETTINGS)).toEqual(evaluate(input, TEST_SETTINGS));
  });
});
