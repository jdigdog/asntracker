import { z } from 'zod';
import { Id, IpAddress, IsoTimestamp, RowId } from '../common';
import { ProbeIdentity } from './source';

export const SampleMode = z.enum(['baseline', 'window', 'settle', 'adhoc']).meta({ id: 'SampleMode' });
export type SampleMode = z.infer<typeof SampleMode>;

/**
 * ok: a complete result. probe_offline / unresolved_target / failed: no usable result; these are
 * never to be read as loss.
 */
export const SampleStatus = z
  .enum(['ok', 'probe_offline', 'unresolved_target', 'failed'])
  .meta({ id: 'SampleStatus' });
export type SampleStatus = z.infer<typeof SampleStatus>;

export const Sample = z
  .object({
    id: RowId,
    /** Measurement row id (see Measurement). */
    measurementId: Id,
    sourceId: Id,
    targetId: Id,
    regionId: Id,
    mode: SampleMode,
    scheduledAt: IsoTimestamp,
    measuredAt: IsoTimestamp,
    status: SampleStatus,
    pathId: RowId.nullable(),
    resolvedAddress: IpAddress.nullable(),
    /** Whether the final hop is the target. Null when status is not ok. */
    reached: z.boolean().nullable(),
    lossPct: z.number().min(0).max(100).nullable(),
    rttAvgMs: z.number().min(0).nullable(),
    rttWorstMs: z.number().min(0).nullable(),
    probe: ProbeIdentity,
    /** Key of the raw provider response in the raw store. */
    rawKey: z.string().nullable(),
  })
  .meta({ id: 'Sample' });
export type Sample = z.infer<typeof Sample>;

export const SampleInput = Sample.omit({ id: true }).meta({ id: 'SampleInput' });
export type SampleInput = z.infer<typeof SampleInput>;
