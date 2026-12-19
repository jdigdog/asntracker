import { describe, expect, it } from 'vitest';
import { TEST_SETTINGS, baseline, offline, sample, sampleInput, target, unreachedSample } from '../testing';
import { latency } from './latency';

const run = (parts: Parameters<typeof sampleInput>[0]) => latency.evaluate(sampleInput(parts), TEST_SETTINGS);
// p95 of 50 ms: the threshold is 50 x 1.2 = 60 ms.
const base = baseline({ rttMs: { p50: 40, p95: 50 } });

describe('LATENCY', () => {
  it('fires above baseline p95 x (1 + p95_plus_ratio) at onset', () => {
    const out = run({ baseline: base, sample: sample({ rttAvgMs: 75 }), previousSample: sample({ rttAvgMs: 45 }) });
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ type: 'LATENCY', severity: 'low' });
    expect(out[0]!.detail).toMatchObject({ rttAvgMs: 75, rttThresholdMs: 60 });
  });

  it('boundary: exactly at the threshold does not fire, just above does', () => {
    expect(run({ baseline: base, sample: sample({ rttAvgMs: 60 }) })).toEqual([]);
    expect(run({ baseline: base, sample: sample({ rttAvgMs: 60.1 }) })).toHaveLength(1);
  });

  it('fires on onset only', () => {
    expect(run({ baseline: base, sample: sample({ rttAvgMs: 90 }), previousSample: sample({ rttAvgMs: 80 }) })).toEqual([]);
    expect(run({ baseline: base, sample: sample({ rttAvgMs: 90 }), previousSample: offline() })).toHaveLength(1);
  });

  it('does not fire for unreached or failed samples, without a baseline, or for learning targets', () => {
    expect(run({ baseline: base, sample: unreachedSample() })).toEqual([]);
    expect(run({ baseline: base, sample: offline() })).toEqual([]);
    expect(run({ baseline: null, sample: sample({ rttAvgMs: 500 }) })).toEqual([]);
    expect(run({ baseline: baseline({ rttMs: { p50: null, p95: null } }), sample: sample({ rttAvgMs: 500 }) })).toEqual([]);
    expect(run({ baseline: base, sample: sample({ rttAvgMs: 500 }), target: target({ state: 'learning' }) })).toEqual([]);
  });
});
