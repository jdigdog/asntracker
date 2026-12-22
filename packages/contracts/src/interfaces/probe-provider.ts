import { z } from 'zod';
import { Asn, IpAddress } from '../common';
import type { ProbeSpec } from '../domain/campaign';
import { Hop } from '../domain/path';
import { SampleStatus } from '../domain/sample';
import { ProbeIdentity } from '../domain/source';

/** A probe available from the provider. tags carry provider tags, e.g. cloud-hosting tags. */
export const ProbeInfo = z
  .object({
    id: z.string().nullable(),
    city: z.string().nullable(),
    country: z.string().nullable(),
    asn: Asn.nullable(),
    network: z.string().nullable(),
    tags: z.array(z.string()),
  })
  .meta({ id: 'ProbeInfo' });
export type ProbeInfo = z.infer<typeof ProbeInfo>;

/** Where to run: a city (and optionally an ASN) per source slot. */
export interface ProbeSelector {
  sourceId: string;
  city: string;
  country?: string | null | undefined;
  asn?: Asn | null | undefined;
}

export interface CreateMeasurementRequest {
  /** Hostname or IP. */
  host: string;
  spec: ProbeSpec;
  probes: ProbeSelector[];
}

/**
 * One probe's result, mapped to contract shapes. sourceId matches ProbeSelector.sourceId when
 * the provider preserves order, otherwise null. When status is not ok, reached, lossPct and
 * the RTTs are null: a failed measurement is never loss. When the target was not reached,
 * lossPct is 100 and RTTs are null.
 */
export const ProbeResult = z
  .object({
    sourceId: z.string().nullable(),
    status: SampleStatus,
    probe: ProbeIdentity,
    resolvedAddress: IpAddress.nullable(),
    reached: z.boolean().nullable(),
    lossPct: z.number().min(0).max(100).nullable(),
    rttAvgMs: z.number().min(0).nullable(),
    rttWorstMs: z.number().min(0).nullable(),
    hops: z.array(Hop),
  })
  .meta({ id: 'ProbeResult' });
export type ProbeResult = z.infer<typeof ProbeResult>;

export type FetchResult =
  | { status: 'pending' }
  | { status: 'finished'; raw: unknown; results: ProbeResult[] }
  | { status: 'failed'; raw: unknown; error: string };

export const ProbeLimits = z
  .object({
    /** Tests remaining in the current period. */
    remaining: z.number().int().min(0),
    limitPerHour: z.number().int().min(0),
    resetAt: z.iso.datetime().nullable(),
    /**
     * Prepaid tests the provider spends once the hourly limit is used up, or null when the
     * provider has none or does not report them. Not hourly: a pool that runs down. Absent means
     * null (added in 1.7.0).
     */
    creditsRemaining: z.number().int().min(0).nullable().optional(),
  })
  .meta({ id: 'ProbeLimits' });
export type ProbeLimits = z.infer<typeof ProbeLimits>;

/** Thrown by providers when rate limited; callers back off until retryAt. */
export class RateLimitedError extends Error {
  constructor(
    message: string,
    readonly retryAt: string | null,
  ) {
    super(message);
    this.name = 'RateLimitedError';
  }
}

/** Data-plane measurement provider. */
export interface ProbeProvider {
  /** Short stable key stored with raw data, e.g. for raw-store paths. */
  readonly key: string;
  listProbes(): Promise<ProbeInfo[]>;
  getLimits(): Promise<ProbeLimits>;
  /** Creates a measurement and returns the provider's id for it. Never waits for results. */
  createMeasurement(request: CreateMeasurementRequest): Promise<{ providerRef: string; raw: unknown }>;
  fetchResult(providerRef: string): Promise<FetchResult>;
}
