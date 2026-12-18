import { z } from 'zod';
import { Asn, Cidr, Id, IpAddress, IsoTimestamp, RowId } from '../common';

export const OriginShare = z
  .object({
    asn: Asn,
    /** Share of observing peers that see this origin, 0..1. */
    peerShare: z.number().min(0).max(1),
  })
  .meta({ id: 'OriginShare' });
export type OriginShare = z.infer<typeof OriginShare>;

/** One poll of one prefix. */
export const BgpState = z
  .object({
    id: RowId,
    prefix: Cidr,
    /** Null when the prefix is unassigned. */
    regionId: Id.nullable(),
    polledAt: IsoTimestamp,
    origins: z.array(OriginShare),
    distinctPathCount: z.number().int().min(0),
    peerCount: z.number().int().min(0),
    collectorCount: z.number().int().min(0),
    /** True when any campaign ASN appears at any position in any AS_PATH. */
    campaignAsnPresent: z.boolean(),
    campaignAsnsSeen: z.array(Asn),
    rawKey: z.string().nullable(),
  })
  .meta({ id: 'BgpState' });
export type BgpState = z.infer<typeof BgpState>;
export const BgpStateInput = BgpState.omit({ id: true }).meta({ id: 'BgpStateInput' });
export type BgpStateInput = z.infer<typeof BgpStateInput>;

export const BgpUpdateKind = z.enum(['announce', 'withdraw']).meta({ id: 'BgpUpdateKind' });
export type BgpUpdateKind = z.infer<typeof BgpUpdateKind>;

/** One prefix in one streamed BGP message. */
export const BgpUpdate = z
  .object({
    id: RowId,
    /** Unique per (message, prefix, kind); used to de-duplicate replays. */
    messageKey: z.string().min(1),
    observedAt: IsoTimestamp,
    collector: z.string().min(1),
    peerAsn: Asn,
    peerAddress: IpAddress.nullable(),
    prefix: Cidr,
    kind: BgpUpdateKind,
    /** Empty for withdrawals. */
    asPath: z.array(Asn),
    regionId: Id.nullable(),
  })
  .meta({ id: 'BgpUpdate' });
export type BgpUpdate = z.infer<typeof BgpUpdate>;
export const BgpUpdateInput = BgpUpdate.omit({ id: true }).meta({ id: 'BgpUpdateInput' });
export type BgpUpdateInput = z.infer<typeof BgpUpdateInput>;

export const WatchedPrefixOrigin = z.enum(['published', 'discovered']).meta({ id: 'WatchedPrefixOrigin' });

export const WatchedPrefix = z
  .object({
    campaignId: Id,
    prefix: Cidr,
    /** The published range this prefix sits inside (itself for published ranges). */
    parentRange: Cidr,
    /** Null means unassigned. */
    regionId: Id.nullable(),
    origin: WatchedPrefixOrigin,
    firstSeenAt: IsoTimestamp,
    lastSeenAt: IsoTimestamp,
    active: z.boolean(),
  })
  .meta({ id: 'WatchedPrefix' });
export type WatchedPrefix = z.infer<typeof WatchedPrefix>;

export const CoverageFeed = z.enum(['stream', 'poll']).meta({ id: 'CoverageFeed' });
export type CoverageFeed = z.infer<typeof CoverageFeed>;

/** A period with no data from a feed, so the UI shows "no data" instead of "no change". */
export const CoverageGap = z
  .object({
    id: Id,
    feed: CoverageFeed,
    startedAt: IsoTimestamp,
    endedAt: IsoTimestamp.nullable(),
    reason: z.string(),
  })
  .meta({ id: 'CoverageGap' });
export type CoverageGap = z.infer<typeof CoverageGap>;
