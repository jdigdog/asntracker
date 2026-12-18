import { z } from 'zod';
import { Id, IsoTimestamp } from '../common';

export const Percentiles = z
  .object({ p50: z.number().nullable(), p95: z.number().nullable() })
  .meta({ id: 'Percentiles' });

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
    lossPct: Percentiles,
    rttMs: Percentiles,
    sampleCount: z.number().int().min(0),
  })
  .meta({ id: 'Baseline' });
export type Baseline = z.infer<typeof Baseline>;
