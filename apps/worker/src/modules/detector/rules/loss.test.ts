import type { Hop } from '@routemon/contracts';
import { PROBE_FIXTURES, loadFixture } from '@routemon/contracts/fixtures';
import { describe, expect, it } from 'vitest';
import { TEST_SETTINGS, baseline, offline, sample, sampleInput, target, unreachedSample } from '../testing';
import { loss } from './loss';

const run = (parts: Parameters<typeof sampleInput>[0]) => loss.evaluate(sampleInput(parts), TEST_SETTINGS);
// Baseline p95 of 1 point: the threshold is 1 + 2 = 3.
const base = baseline({ lossPct: { p50: 0, p95: 1 } });

describe('LOSS', () => {
  it('fires above baseline p95 + p95_plus_points at onset', () => {
    const out = run({ baseline: base, sample: sample({ lossPct: 12.5 }), previousSample: sample({ lossPct: 0 }) });
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ type: 'LOSS', severity: 'medium', after: { kind: 'sample' } });
    expect(out[0]!.detail).toMatchObject({ lossPct: 12.5, lossThresholdPct: 3 });
  });

  it('boundary: exactly at the threshold does not fire, just above does', () => {
    expect(run({ baseline: base, sample: sample({ lossPct: 3 }) })).toEqual([]);
    expect(run({ baseline: base, sample: sample({ lossPct: 3.01 }) })).toHaveLength(1);
  });

  it('fires on onset only: not while the previous sample was already above the threshold', () => {
    expect(run({ baseline: base, sample: sample({ lossPct: 25 }), previousSample: sample({ lossPct: 12.5 }) })).toEqual([]);
    // A probe failure in between is not a reading: the next lossy sample is an onset again.
    expect(run({ baseline: base, sample: sample({ lossPct: 25 }), previousSample: offline() })).toHaveLength(1);
    // Recovered, then lossy again.
    expect(run({ baseline: base, sample: sample({ lossPct: 25 }), previousSample: sample({ lossPct: 3 }) })).toHaveLength(1);
  });

  it('is not raised when the target was not reached (that is UNREACHABLE) or the probe failed', () => {
    expect(run({ baseline: base, sample: unreachedSample() })).toEqual([]);
    expect(run({ baseline: base, sample: offline() })).toEqual([]);
  });

  it('raises nothing without a loss baseline or for a learning target', () => {
    expect(run({ baseline: null, sample: sample({ lossPct: 50 }) })).toEqual([]);
    expect(run({ baseline: baseline({ lossPct: { p50: null, p95: null } }), sample: sample({ lossPct: 50 }) })).toEqual([]);
    expect(run({ baseline: base, sample: sample({ lossPct: 50 }), target: target({ state: 'learning' }) })).toEqual([]);
  });

  it('absorbs last-hop loss that is normal for the pair: p95 of 66.7 does not fire on 66.7', () => {
    const lossy = baseline({ lossPct: { p50: 33.3, p95: 66.7 } });
    expect(run({ baseline: lossy, sample: sample({ lossPct: 66.7 }) })).toEqual([]);
    expect(run({ baseline: lossy, sample: sample({ lossPct: 33.3 }) })).toEqual([]);
  });

  it('never fires on blank cloud hops: the provider fixture with two silent hops before the target', () => {
    const fx = loadFixture(`${PROBE_FIXTURES}/mtr-tcp-blank-aws-hops.json`);
    const result = (fx.expected as { results: { reached: boolean; lossPct: number; rttAvgMs: number; hops: Hop[] }[] }).results[0]!;
    expect(result.hops.some((h) => !h.answered)).toBe(true);
    const s = sample({ reached: result.reached, lossPct: result.lossPct, rttAvgMs: result.rttAvgMs });
    expect(run({ baseline: baseline({ lossPct: { p50: 0, p95: 0 } }), sample: s })).toEqual([]);
  });
});
