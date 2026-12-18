import { z } from 'zod';
import { Asn, Id, IsoTimestamp } from '../common';

export const SourceType = z.enum(['eyeball', 'datacenter', 'any']).meta({ id: 'SourceType' });
export type SourceType = z.infer<typeof SourceType>;

/** Identity of the probe that actually ran a measurement. */
export const ProbeIdentity = z
  .object({
    asn: Asn.nullable(),
    city: z.string().nullable(),
    country: z.string().nullable(),
    network: z.string().nullable(),
  })
  .meta({ id: 'ProbeIdentity' });
export type ProbeIdentity = z.infer<typeof ProbeIdentity>;

/**
 * A source slot. Primary slots have fallbackFor = null; fallback rows point at the primary
 * slot they stand in for, ordered by rank.
 */
export const Source = z
  .object({
    id: Id,
    campaignId: Id,
    metro: z.string().min(1),
    country: z.string().nullable(),
    asn: Asn.nullable(),
    networkName: z.string().nullable(),
    type: SourceType.nullable(),
    fallbackFor: Id.nullable(),
    rank: z.number().int().min(0),
    /** Region whose seed entry created this slot (informational; probing is full mesh). */
    regionId: Id.nullable(),
    enabled: z.boolean(),
    lastProbe: ProbeIdentity.extend({ at: IsoTimestamp }).nullable(),
  })
  .meta({ id: 'Source' });
export type Source = z.infer<typeof Source>;
