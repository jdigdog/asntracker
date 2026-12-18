import { describe, expect, it } from 'vitest';
import { TEST_SETTINGS, offline, sample, sampleInput, target, unreachedSample } from '../testing';
import { unreachable } from './unreachable';

const run = (parts: Parameters<typeof sampleInput>[0]) => unreachable.evaluate(sampleInput(parts), TEST_SETTINGS);

describe('UNREACHABLE', () => {
  it('fires when the target is not reached and the previous sample reached it', () => {
    const prev = sample();
    const out = run({ sample: unreachedSample(), previousSample: prev });
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ type: 'UNREACHABLE', severity: 'high', before: { kind: 'sample', id: prev.id } });
    expect(out[0]!.detail).toMatchObject({ reached: false, lossPct: 100 });
  });

  it('fires on onset only: not while the previous complete result was also unreached', () => {
    expect(run({ sample: unreachedSample(), previousSample: unreachedSample() })).toEqual([]);
  });

  it('boundary: a probe failure before is not a reading, and a first sample counts as onset', () => {
    expect(run({ sample: unreachedSample(), previousSample: offline() })).toHaveLength(1);
    expect(run({ sample: unreachedSample(), previousSample: null })).toHaveLength(1);
  });

  it('does not fire for reached samples, probe failures or learning targets', () => {
    expect(run({ sample: sample(), previousSample: sample() })).toEqual([]);
    expect(run({ sample: offline(), previousSample: sample() })).toEqual([]);
    expect(run({ sample: sample({ status: 'unresolved_target', reached: null, lossPct: null }) })).toEqual([]);
    expect(run({ sample: unreachedSample(), previousSample: sample(), target: target({ state: 'learning' }) })).toEqual([]);
  });

  it('needs no baseline', () => {
    expect(run({ sample: unreachedSample(), previousSample: sample(), baseline: null })).toHaveLength(1);
  });
});
