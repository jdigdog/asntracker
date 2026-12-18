import { z } from 'zod';

/** UTC ISO 8601 timestamp with a trailing Z, e.g. 2027-01-09T17:00:00Z or 2027-01-09T17:00:00.000Z. */
export const IsoTimestamp = z.iso.datetime({ offset: false }).meta({ id: 'IsoTimestamp' });
export type IsoTimestamp = z.infer<typeof IsoTimestamp>;

/** Autonomous system number (32-bit). */
export const Asn = z.number().int().min(0).max(4294967295).meta({ id: 'Asn' });
export type Asn = z.infer<typeof Asn>;

/** IPv4 or IPv6 address. */
export const IpAddress = z.union([z.ipv4(), z.ipv6()]).meta({ id: 'IpAddress' });
export type IpAddress = z.infer<typeof IpAddress>;

/** IPv4 or IPv6 prefix in CIDR notation. */
export const Cidr = z.union([z.cidrv4(), z.cidrv6()]).meta({ id: 'Cidr' });
export type Cidr = z.infer<typeof Cidr>;

/** Text identifier for configuration entities. */
export const Id = z.string().min(1).max(200);
export type Id = z.infer<typeof Id>;

/** Integer identifier for high-volume rows (samples, paths, BGP rows, audit). */
export const RowId = z.number().int().positive();
export type RowId = z.infer<typeof RowId>;

export const TimeRange = z
  .object({ from: IsoTimestamp, to: IsoTimestamp })
  .refine((r) => r.from <= r.to, 'from must not be after to')
  .meta({ id: 'TimeRange' });
export type TimeRange = z.infer<typeof TimeRange>;

/** Opaque pagination cursor. Clients pass it back unchanged. */
export const Cursor = z.string().min(1).max(1000);
export type Cursor = z.infer<typeof Cursor>;

export interface PageRequest {
  cursor?: Cursor | undefined;
  /** Maximum items to return. Implementations cap this at MAX_PAGE_SIZE. */
  limit?: number | undefined;
}

export const MAX_PAGE_SIZE = 500;
export const DEFAULT_PAGE_SIZE = 100;

export interface Page<T> {
  items: T[];
  nextCursor: Cursor | null;
}

/** Zod helper for a page of T in API responses. */
export const pageOf = <T extends z.ZodType>(item: T) =>
  z.object({ items: z.array(item), nextCursor: Cursor.nullable() });

/** Arbitrary JSON value. */
export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
export const Json: z.ZodType<Json> = z.lazy(() =>
  z.union([z.string(), z.number(), z.boolean(), z.null(), z.array(Json), z.record(z.string(), Json)]),
);
