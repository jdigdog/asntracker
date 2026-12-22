import { describe, expect, it } from 'vitest';
import { computeBaseline, lossThreshold, percentile, rttThreshold } from './baseline';
import { SOURCE, TARGET, TEST_SETTINGS, baseline, offline, sample, unreachedSample } from './testing';

const ENRICHED_AT = '2027-01-01T00:00:00Z';
const paths = new Map<number, { asHash: string | null; enrichedAt: string | null }>([
  [1, { asHash: 'as-a', enrichedAt: ENRICHED_AT }],
  [2, { asHash: 'as-b', enrichedAt: ENRICHED_AT }],
  [3, { asHash: 'as-rare', enrichedAt: ENRICHED_AT }],
  [4, { asHash: null, enrichedAt: ENRICHED_AT }],
  // Probe paths: hop ASNs as the probe reported them (enrichment skipped or not yet on).
  [5, { asHash: 'as-a-probe', enrichedAt: null }],
  [6, { asHash: 'as-b-probe', enrichedAt: null }],
]);
const compute = (samples: ReturnType<typeof sample>[], lossSince: string | null = null, enrichedPathsOnly = false, minEnriched = 1) =>
  computeBaseline(
    { sourceId: SOURCE, targetId: TARGET, epoch: 0, computedAt: '2027-01-08T00:00:00Z', samples, paths, lossSince, enrichedPathsOnly },
    { ...TEST_SETTINGS, 'detect.baseline.min_enriched_samples': minEnriched },
  );

describe('percentile', () => {
  it('uses nearest rank', () => {
    expect(percentile([], 95)).toBeNull();
    expect(percentile([5], 95)).toBe(5);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 50)).toBe(5);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 95)).toBe(10);
    expect(percentile(Array.from({ length: 100 }, (_, i) => i + 1), 95)).toBe(95);
  });
});

describe('computeBaseline', () => {
  it('keeps every as_hash at or above min share, so ECMP paths are all normal', () => {
    // 19 + 19 + 1 + 1 (no AS) = 40 samples; as-rare has 1/39 < 5%.
    const samples = [
      ...Array.from({ length: 19 }, () => sample({ pathId: 1 })),
      ...Array.from({ length: 19 }, () => sample({ pathId: 2 })),
      sample({ pathId: 3 }),
      sample({ pathId: 4 }),
    ];
    const b = compute(samples);
    expect(b.asHashes.map((h) => h.hash)).toEqual(['as-a', 'as-b']);
    expect(b.sampleCount).toBe(40);
  });

  it('boundary: a share of exactly min share is kept, just below is dropped', () => {
    const at = compute([...Array.from({ length: 19 }, () => sample({ pathId: 1 })), sample({ pathId: 3 })]);
    expect(at.asHashes.find((h) => h.hash === 'as-rare')?.share).toBe(0.05);
    const below = compute([...Array.from({ length: 20 }, () => sample({ pathId: 1 })), sample({ pathId: 3 })]);
    expect(below.asHashes.map((h) => h.hash)).toEqual(['as-a']);
  });

  it('uses reached samples only for paths, loss and RTT; probe failures are never loss', () => {
    const b = compute([sample({ pathId: 1, lossPct: 0, rttAvgMs: 10 }), unreachedSample({ pathId: 3 }), offline({ pathId: null }), sample({ pathId: 1, lossPct: 0, rttAvgMs: 12 })]);
    expect(b.asHashes).toEqual([{ hash: 'as-a', share: 1 }]);
    expect(b.lossPct).toEqual({ p50: 0, p95: 0 });
    expect(b.rttMs).toEqual({ p50: 10, p95: 12 });
    expect(b.sampleCount).toBe(3);
  });

  it('absorbs common last-hop loss into p95', () => {
    // 30% of samples at 33.3-66.7% last-hop loss.
    const samples = Array.from({ length: 100 }, (_, i) => sample({ pathId: 1, lossPct: i < 70 ? 0 : i < 85 ? 33.3 : 66.7 }));
    const b = compute(samples);
    expect(b.lossPct.p95).toBe(66.7);
    expect(lossThreshold(b, TEST_SETTINGS)).toBe(68.7);
  });

  it('leaves coarse loss readings before detect.loss.baseline_since out of the loss percentiles only', () => {
    const coarse = Array.from({ length: 10 }, (_, i) => sample({ pathId: 1, lossPct: 66.7, rttAvgMs: 10, measuredAt: `2026-12-18T2${i % 4}:00:30Z` }));
    const fine = Array.from({ length: 10 }, () => sample({ pathId: 1, lossPct: 0, rttAvgMs: 10, measuredAt: '2026-12-19T12:00:30Z' }));
    expect(compute([...coarse, ...fine]).lossPct.p95).toBe(66.7);
    const cut = compute([...coarse, ...fine], '2026-12-19T00:00:00Z');
    expect(cut.lossPct.p95).toBe(0);
    expect(cut.sampleCount).toBe(20);
    expect(cut.asHashes).toEqual([{ hash: 'as-a', share: 1 }]);
  });

  describe('with enrichment on', () => {
    // 10 enriched samples on as-a and 1 on as-b (1/11 = 9.1%), plus 12 samples whose
    // enrichment was skipped and that kept their probe paths.
    const mixed = [
      ...Array.from({ length: 10 }, () => sample({ pathId: 1, lossPct: 0, rttAvgMs: 10 })),
      sample({ pathId: 2, lossPct: 0, rttAvgMs: 10 }),
      ...Array.from({ length: 11 }, () => sample({ pathId: 5, lossPct: 2, rttAvgMs: 30 })),
      sample({ pathId: 6, lossPct: 2, rttAvgMs: 30 }),
    ];

    it('counting probe paths dilutes an enriched ECMP path below min share (the bug)', () => {
      // as-b: 1/23 = 4.3% < 5%, so a later as-b sample would raise AS_PATH_SHIFT.
      const b = compute(mixed);
      expect(b.asHashes.map((h) => h.hash)).toEqual(['as-a-probe', 'as-a']);
    });

    it('counts only samples on enriched paths for the path set', () => {
      const b = compute(mixed, null, true);
      expect(b.asHashes).toEqual([
        { hash: 'as-a', share: 0.909091 },
        { hash: 'as-b', share: 0.090909 },
      ]);
    });

    it('still uses every reached sample for loss and RTT, and in sampleCount', () => {
      const b = compute(mixed, null, true);
      // 11 of 23 readings come from enriched paths and 12 from probe paths: both halves count.
      expect(b.lossPct).toEqual({ p50: 2, p95: 2 });
      expect(b.rttMs).toEqual({ p50: 30, p95: 30 });
      expect(b.sampleCount).toBe(23);
    });

    it('records pathBasis: enriched when enriched paths were counted, probe with enrichment off', () => {
      expect(compute(mixed, null, true).pathBasis).toBe('enriched');
      expect(compute(mixed).pathBasis).toBe('probe');
    });

    it('falls back to the probe paths (pathBasis probe) when no sample is on an enriched path yet, so AS_PATH_SHIFT keeps a path set', () => {
      const b = compute([sample({ pathId: 5 }), sample({ pathId: 5 }), sample({ pathId: 6 })], null, true);
      expect(b.pathBasis).toBe('probe');
      expect(b.asHashes).toEqual([
        { hash: 'as-a-probe', share: 0.666667 },
        { hash: 'as-b-probe', share: 0.333333 },
      ]);
      expect(b.rttMs.p50).not.toBeNull();
    });

    describe('detect.baseline.min_enriched_samples', () => {
      // ECMP: the pair balances over two AS paths. On probe paths both are well represented
      // (as-a-probe 12, as-b-probe 12); only a couple of samples are enriched yet, all on as-a.
      const ecmp = (enrichedOnA: number) => [
        ...Array.from({ length: 12 }, () => sample({ pathId: 5 })),
        ...Array.from({ length: 12 }, () => sample({ pathId: 6 })),
        ...Array.from({ length: enrichedOnA }, () => sample({ pathId: 1 })),
      ];
      const probeSet = (n: number) => [
        { hash: 'as-a-probe', share: Math.round((12 / (24 + n)) * 1e6) / 1e6 },
        { hash: 'as-b-probe', share: Math.round((12 / (24 + n)) * 1e6) / 1e6 },
      ];

      it('keeps the probe path set with 1 or 2 enriched ECMP samples, so the other ECMP path stays normal', () => {
        for (const n of [1, 2]) {
          const b = compute(ecmp(n), null, true, 3);
          expect(b.pathBasis).toBe('probe');
          // The enriched as-a samples are counted too (their hash is only one more entry); as-b
          // stays in the set rather than going missing as it would from an as-a-only set.
          expect(b.asHashes.slice(0, 2)).toEqual(probeSet(n));
        }
      });

      it('boundary: exactly the minimum switches to enriched paths only, one fewer does not', () => {
        expect(compute(ecmp(3), null, true, 3).pathBasis).toBe('enriched');
        expect(compute(ecmp(3), null, true, 3).asHashes).toEqual([{ hash: 'as-a', share: 1 }]);
        expect(compute(ecmp(2), null, true, 3).pathBasis).toBe('probe');
      });

      it('defaults to 48: a day of hourly enriched samples is not enough', () => {
        const day = Array.from({ length: 24 }, () => sample({ pathId: 1 }));
        const b = computeBaseline(
          { sourceId: SOURCE, targetId: TARGET, epoch: 0, computedAt: '2027-01-08T00:00:00Z', samples: [...day, ...ecmp(0)], paths, lossSince: null, enrichedPathsOnly: true },
          TEST_SETTINGS,
        );
        expect(TEST_SETTINGS['detect.baseline.min_enriched_samples']).toBe(48);
        expect(b.pathBasis).toBe('probe');
      });

      it('counts only reached samples with an as_hash on enriched paths', () => {
        // Two enriched samples, but one is unreached and one has no as_hash: 0 count, not 2.
        const b = compute([...ecmp(0), unreachedSample({ pathId: 1 }), sample({ pathId: 4 })], null, true, 1);
        expect(b.pathBasis).toBe('probe');
      });
    });
  });

  it('gives null percentiles and no paths without reached samples', () => {
    const b = compute([unreachedSample(), offline()]);
    expect(b.asHashes).toEqual([]);
    expect(b.lossPct).toEqual({ p50: null, p95: null });
    expect(lossThreshold(b, TEST_SETTINGS)).toBeNull();
    expect(rttThreshold(b, TEST_SETTINGS)).toBeNull();
  });
});

describe('thresholds', () => {
  it('come from settings', () => {
    const b = baseline({ lossPct: { p50: 0, p95: 1.5 }, rttMs: { p50: 9, p95: 10 } });
    expect(lossThreshold(b, TEST_SETTINGS)).toBe(3.5);
    expect(rttThreshold(b, TEST_SETTINGS)).toBe(12);
    expect(lossThreshold(b, { ...TEST_SETTINGS, 'detect.loss.p95_plus_points': 5 })).toBe(6.5);
    expect(rttThreshold(b, { ...TEST_SETTINGS, 'detect.latency.p95_plus_ratio': 0.5 })).toBe(15);
    expect(lossThreshold(null, TEST_SETTINGS)).toBeNull();
  });
});
