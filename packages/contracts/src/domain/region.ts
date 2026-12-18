import { z } from 'zod';
import { Asn, Id, IsoTimestamp } from '../common';

export const Region = z
  .object({
    id: Id,
    campaignId: Id,
    name: z.string().min(1),
    /** Cloud region code the region maps to. */
    awsRegion: z.string().min(1),
    /** The ASN being introduced for this region. Matched at any AS_PATH position. */
    asn: Asn,
    windowStart: IsoTimestamp,
    windowEnd: IsoTimestamp,
    enabled: z.boolean(),
  })
  .meta({ id: 'Region' });
export type Region = z.infer<typeof Region>;

export const RegionMode = z.enum(['baseline', 'window', 'settle']).meta({ id: 'RegionMode' });
export type RegionMode = z.infer<typeof RegionMode>;
