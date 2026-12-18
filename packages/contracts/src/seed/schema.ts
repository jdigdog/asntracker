import { z } from 'zod';
import { Asn, Cidr, IsoTimestamp } from '../common';
import { ProbeProtocol, ProbeType } from '../domain/campaign';

/** Shape of seed/campaign-N.json. */
export const SeedFile = z.object({
  _notes: z.array(z.string()).optional(),
  campaign: z.object({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
    name: z.string().min(1),
    excluded_source_asns: z.array(Asn),
    default_probe: z.object({ type: ProbeType, protocol: ProbeProtocol, port: z.number().int().min(1).max(65535).nullable() }),
    published_ranges: z.array(z.object({ scope: z.string().min(1), prefix: Cidr })),
  }),
  regions: z
    .array(
      z.object({
        name: z.string().min(1),
        aws_region: z.string().regex(/^[a-z0-9-]+$/),
        asn: Asn,
        window_start: IsoTimestamp,
        window_end: IsoTimestamp,
        target: z.string().min(1).nullable(),
        source_metro: z.array(z.string().min(1)).min(1),
      }),
    )
    .min(1),
  settings: z.record(z.string(), z.unknown()),
});
export type SeedFile = z.infer<typeof SeedFile>;

/** Shape of src/settings-defaults.json. */
export const SettingsDefaultsFile = z.object({
  _notes: z.array(z.string()).optional(),
  settings: z.record(z.string(), z.unknown()),
});
