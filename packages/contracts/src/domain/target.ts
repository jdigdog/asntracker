import { z } from 'zod';
import { Id, IsoTimestamp } from '../common';
import { Port, ProbeProtocol, ProbeType } from './campaign';

export const TargetState = z.enum(['learning', 'active', 'retired']).meta({ id: 'TargetState' });
export type TargetState = z.infer<typeof TargetState>;

export const Target = z
  .object({
    id: Id,
    campaignId: Id,
    regionId: Id,
    /** Hostname or IP address. */
    host: z.string().min(1).max(253),
    probeType: ProbeType,
    protocol: ProbeProtocol,
    port: Port.nullable(),
    enabled: z.boolean(),
    /** New targets start in learning; the Detector raises nothing for them and promotes them to active. */
    state: TargetState,
    label: z.string().nullable(),
    notes: z.string().nullable(),
    /** Reason given when the address lies outside the campaign's published ranges. */
    overrideReason: z.string().nullable(),
    /** Incremented when host, protocol or port changes; baselines are keyed by epoch. */
    baselineEpoch: z.number().int().min(0),
    stateChangedAt: IsoTimestamp,
    createdAt: IsoTimestamp,
    updatedAt: IsoTimestamp,
  })
  .meta({ id: 'Target' });
export type Target = z.infer<typeof Target>;
