import { describe, expect, it } from 'vitest';
import { TARGET_ADDRESS, TEST_SETTINGS, baseline, offline, path, sample, sampleInput, target, unreachedSample, type HopSpec } from '../testing';
import { asPathShift } from './as-path-shift';

const via = (transit: number, origin = 64496): HopSpec[] => [
  ['203.0.113.1', 64501],
  ['203.0.113.33', transit],
  [null, null],
  [TARGET_ADDRESS, origin],
];
const normal1 = path(via(64502));
const normal2 = path(via(64506));
const shifted = path(via(64503));
const base = baseline({ asHashes: [{ hash: normal1.asHash!, share: 0.5 }, { hash: normal2.asHash!, share: 0.5 }] });
const run = (parts: Parameters<typeof sampleInput>[0]) => asPathShift.evaluate(sampleInput({ baseline: base, ...parts }), TEST_SETTINGS);

describe('AS_PATH_SHIFT', () => {
  it('fires when a reached sample uses an AS path outside the baseline set', () => {
    const out = run({ path: shifted, previousPath: normal1 });
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ type: 'AS_PATH_SHIFT', severity: 'medium', before: { kind: 'path', id: normal1.id }, after: { kind: 'path', id: shifted.id } });
    expect(out[0]!.detail).toMatchObject({ asHash: shifted.asHash, asPath: [64501, 64503, 64496], previousAsHash: normal1.asHash });
    expect(out[0]!.detail.unresolvedSegments).toEqual([{ fromTtl: 3, toTtl: 3, hops: 1, nearDestination: true }]);
  });

  it('does not fire on ECMP alternation between baseline paths', () => {
    const seq = [normal1, normal2, normal1, normal2, normal2, normal1];
    const fired = seq.flatMap((p, i) => run({ path: p, previousPath: seq[i - 1] ?? null }));
    expect(fired).toEqual([]);
  });

  it('fires once per new path: a path already raised in this epoch does not fire again', () => {
    expect(run({ path: shifted, seenAsHashes: [shifted.asHash!] })).toEqual([]);
    expect(run({ path: shifted, seenAsHashes: ['other'] })).toHaveLength(1);
  });

  it('does not fire when the target was not reached, the sample failed, or the target is learning', () => {
    expect(run({ path: shifted, sample: unreachedSample() })).toEqual([]);
    expect(run({ path: shifted, sample: offline() })).toEqual([]);
    expect(run({ path: shifted, target: target({ state: 'learning' }) })).toEqual([]);
    expect(run({ path: shifted, target: target({ state: 'retired' }) })).toEqual([]);
  });

  it('does not fire without a path baseline or an AS path', () => {
    expect(asPathShift.evaluate(sampleInput({ path: shifted, baseline: null }), TEST_SETTINGS)).toEqual([]);
    expect(asPathShift.evaluate(sampleInput({ path: shifted, baseline: baseline({ asHashes: [] }) }), TEST_SETTINGS)).toEqual([]);
    expect(run({ path: path([[null, null], [TARGET_ADDRESS, null]]) })).toEqual([]);
    expect(run({ path: null })).toEqual([]);
  });

  it('boundary: a hash kept in the baseline at exactly min share is normal', () => {
    const edge = baseline({ asHashes: [{ hash: shifted.asHash!, share: TEST_SETTINGS['detect.baseline.min_share'] }] });
    expect(asPathShift.evaluate(sampleInput({ path: shifted, baseline: edge, sample: sample() }), TEST_SETTINGS)).toEqual([]);
  });

  it('ignores BGP input', () => {
    expect(asPathShift.accepts).toEqual(['sample']);
  });
});
