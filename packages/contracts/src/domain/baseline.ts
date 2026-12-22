import { z } from 'zod';
import { Id, IsoTimestamp } from '../common';

export const Percentiles = z
  .object({ p50: z.number().nullable(), p95: z.number().nullable() })
  .meta({ id: 'Percentiles' });

/** Which hop ASNs a baseline's as_hash set was built from. */
export const BaselinePathBasis = z.enum(['probe', 'enriched']).meta({ id: 'BaselinePathBasis' });
export type BaselinePathBasis = z.infer<typeof BaselinePathBasis>;

/** Per source-target pair and target baseline epoch. Frozen at window start. */
export const Baseline = z
  .object({
    sourceId: Id,
    targetId: Id,
    epoch: z.number().int().min(0),
    computedAt: IsoTimestamp,
    frozen: z.boolean(),
    /** as_hash values seen in at least detect.baseline.min_share of pre-window samples. */
    asHashes: z.array(z.object({ hash: z.string(), share: z.number().min(0).max(1) })),
    /** 'probe': as_hashes of paths as the probe reported them; 'enriched': enriched paths only. */
    pathBasis: BaselinePathBasis,
    lossPct: Percentiles,
    rttMs: Percentiles,
    sampleCount: z.number().int().min(0),
  })
  .meta({ id: 'Baseline' });
export type Baseline = z.infer<typeof Baseline>;
