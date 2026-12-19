import { describe, expect, it } from 'vitest';
import { TARGET_ADDRESS, TEST_SETTINGS, baseline, path, sample, sampleInput, unreachedSample, type HopSpec } from '../testing';
import { ipDifferences, ipPathShift } from './ip-path-shift';

const routers = (second: string, third: string | null): HopSpec[] => [
  ['203.0.113.1', 64501],
  [second, 64502],
  [third, third === null ? null : 64502],
  [TARGET_ADDRESS, 64496],
];
const before = path(routers('203.0.113.33', '203.0.113.34'));
const moved = path(routers('203.0.113.40', '203.0.113.34'));
const thirdSilent = path(routers('203.0.113.33', null), { asHash: before.asHash });
const base = baseline({ asHashes: [{ hash: before.asHash!, share: 1 }] });
const windowSample = () => sample({ mode: 'window' });
const run = (parts: Parameters<typeof sampleInput>[0]) => ipPathShift.evaluate(sampleInput({ baseline: base, sample: windowSample(), ...parts }), TEST_SETTINGS);

describe('IP_PATH_SHIFT', () => {
  it('fires (low severity) when answered hops move to other routers on the same normal AS path', () => {
    const out = run({ path: moved, previousPath: before });
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ type: 'IP_PATH_SHIFT', severity: 'low' });
    expect(out[0]!.detail.changedHops).toEqual([{ ttl: 2, before: '203.0.113.33', after: '203.0.113.40' }]);
  });

  it('does not fire when a hop merely stops answering (unresolved segment)', () => {
    expect(ipDifferences(before.hops, thirdSilent.hops)).toEqual([]);
    expect(run({ path: thirdSilent, previousPath: before })).toEqual([]);
  });

  it('does not fire in baseline mode, on an unchanged path, or once raised', () => {
    expect(run({ path: moved, previousPath: before, sample: sample({ mode: 'baseline' }) })).toEqual([]);
    expect(run({ path: before, previousPath: before })).toEqual([]);
    expect(run({ path: moved, previousPath: before, seenIpHashes: [moved.ipHash] })).toEqual([]);
  });

  it('does not fire when the AS path changed too (that is AS_PATH_SHIFT) or is not normal', () => {
    const otherAs = path([['203.0.113.1', 64501], ['203.0.113.65', 64503], [TARGET_ADDRESS, 64496]]);
    expect(run({ path: otherAs, previousPath: before })).toEqual([]);
    expect(run({ path: moved, previousPath: before, baseline: baseline({ asHashes: [{ hash: 'other', share: 1 }] }) })).toEqual([]);
  });

  it('does not fire without a previous path, a baseline, or when the target was not reached', () => {
    expect(run({ path: moved, previousPath: null })).toEqual([]);
    expect(run({ path: moved, previousPath: before, baseline: null })).toEqual([]);
    expect(run({ path: moved, previousPath: before, sample: unreachedSample({ mode: 'window' }) })).toEqual([]);
  });

  it('fires in settle mode as in window mode', () => {
    expect(run({ path: moved, previousPath: before, sample: sample({ mode: 'settle' }) })).toHaveLength(1);
  });
});
