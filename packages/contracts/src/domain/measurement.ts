import { z } from 'zod';
import { Id, IsoTimestamp } from '../common';
import { SampleMode } from './sample';

export const MeasurementStatus = z.enum(['pending', 'fetched', 'failed']).meta({ id: 'MeasurementStatus' });
export type MeasurementStatus = z.infer<typeof MeasurementStatus>;

export const CollectReason = z.enum(['scheduled', 'adhoc']).meta({ id: 'CollectReason' });
export type CollectReason = z.infer<typeof CollectReason>;

/** A measurement created on tick N and fetched on a later tick. */
export const Measurement = z
  .object({
    id: Id,
    /** Opaque id assigned by the probe provider. */
    providerRef: z.string().min(1),
    targetId: Id,
    sourceIds: z.array(Id),
    mode: SampleMode,
    reason: CollectReason,
    /** Set for admin test requests so the result can be looked up. */
    requestId: Id.nullable(),
    requestedAt: IsoTimestamp,
    status: MeasurementStatus,
    attempts: z.number().int().min(0),
    nextFetchAt: IsoTimestamp.nullable(),
    error: z.string().nullable(),
  })
  .meta({ id: 'Measurement' });
export type Measurement = z.infer<typeof Measurement>;
