import { z } from 'zod';
import { Asn } from '../common';

/**
 * What an ASN is to the campaign, from seed and D1 data only:
 * - region: the new origin ASN of a campaign region;
 * - excluded_source: a network the campaign excludes as a probe source (the legacy cloud
 *   origin networks, in campaign one);
 * - probe_network: the network of a selected source probe;
 * - other: anything else (transit, peers).
 * When an ASN has more than one role, the first in this order wins.
 */
export const AsnRole = z.enum(['region', 'excluded_source', 'probe_network', 'other']).meta({ id: 'AsnRole' });
export type AsnRole = z.infer<typeof AsnRole>;

export const AsnInfo = z
  .object({
    asn: Asn,
    /** Holder name, or null when none is known yet. */
    name: z.string().nullable(),
    role: AsnRole,
  })
  .meta({ id: 'AsnInfo' });
export type AsnInfo = z.infer<typeof AsnInfo>;
