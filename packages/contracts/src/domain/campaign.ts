import { z } from 'zod';
import { Asn, Cidr, Id, IsoTimestamp } from '../common';

export const ProbeType = z.enum(['mtr', 'ping']).meta({ id: 'ProbeType' });
export type ProbeType = z.infer<typeof ProbeType>;

export const ProbeProtocol = z.enum(['TCP', 'UDP', 'ICMP']).meta({ id: 'ProbeProtocol' });
export type ProbeProtocol = z.infer<typeof ProbeProtocol>;

export const Port = z.number().int().min(1).max(65535);

export const ProbeSpec = z
  .object({ type: ProbeType, protocol: ProbeProtocol, port: Port.nullable() })
  .meta({ id: 'ProbeSpec' });
export type ProbeSpec = z.infer<typeof ProbeSpec>;

export const PublishedRange = z
  .object({ scope: z.string().min(1), prefix: Cidr })
  .meta({ id: 'PublishedRange' });
export type PublishedRange = z.infer<typeof PublishedRange>;

export const Campaign = z
  .object({
    id: Id,
    name: z.string().min(1),
    publishedRanges: z.array(PublishedRange),
    /** Source probes on these networks are never selected. */
    excludedSourceAsns: z.array(Asn),
    defaultProbe: ProbeSpec,
    notes: z.array(z.string()),
    createdAt: IsoTimestamp,
  })
  .meta({ id: 'Campaign' });
export type Campaign = z.infer<typeof Campaign>;
