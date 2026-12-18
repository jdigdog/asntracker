import { z } from 'zod';
import { Asn, IpAddress, IsoTimestamp, RowId } from '../common';

export const Hop = z
  .object({
    ttl: z.number().int().min(1).max(255),
    /** False when the hop did not answer (shown as '*'). Unanswered hops are an unresolved segment, never loss. */
    answered: z.boolean(),
    address: IpAddress.nullable(),
    hostname: z.string().nullable(),
    asn: Asn.nullable(),
    asnName: z.string().nullable(),
    sent: z.number().int().min(0),
    received: z.number().int().min(0),
    lossPct: z.number().min(0).max(100).nullable(),
    rttBestMs: z.number().min(0).nullable(),
    rttAvgMs: z.number().min(0).nullable(),
    rttWorstMs: z.number().min(0).nullable(),
  })
  .meta({ id: 'Hop' });
export type Hop = z.infer<typeof Hop>;

export const Path = z
  .object({
    id: RowId,
    /** See hash.ts ipHash. */
    ipHash: z.string().min(1),
    /** See hash.ts asHash. Null when no answered hop has a known ASN. Fixed at insert. */
    asHash: z.string().min(1).nullable(),
    hops: z.array(Hop),
    hopCount: z.number().int().min(0),
    firstSeenAt: IsoTimestamp,
    enrichedAt: IsoTimestamp.nullable(),
  })
  .meta({ id: 'Path' });
export type Path = z.infer<typeof Path>;

export type PathInput = Omit<Path, 'id'>;
