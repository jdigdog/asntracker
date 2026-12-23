import { z } from 'zod';
import { Asn, Cidr, Cursor, Id, IsoTimestamp, Json, RowId, pageOf } from '../common';
import { ResourceDefinition } from '../admin/resource';
import { AsnInfo } from '../domain/asn';
import { AuditEntry, Role } from '../domain/audit';
import { AsnSighting, BgpState, CoverageGap } from '../domain/bgp';
import { Campaign, Port, ProbeProtocol, ProbeType } from '../domain/campaign';
import { Event } from '../domain/event';
import { AffectedSource, Incident } from '../domain/incident';
import { Path } from '../domain/path';
import { Region } from '../domain/region';
import { ReportDraft } from '../domain/report';
import { Sample } from '../domain/sample';
import { Setting } from '../domain/settings';
import { Source } from '../domain/source';
import { Target } from '../domain/target';

/* ---------- shared ---------- */

export const ErrorResponse = z
  .object({ error: z.object({ code: z.string(), message: z.string() }) })
  .meta({ id: 'ErrorResponse' });
export type ErrorResponse = z.infer<typeof ErrorResponse>;

export const ERROR_CODES = [
  'bad_request',
  'range_too_large',
  'unauthenticated',
  'forbidden',
  'not_found',
  'conflict',
  'validation_failed',
  'internal',
] as const;

/* ---------- read routes ---------- */

export const MeResponse = z.object({ user: z.string(), role: Role }).meta({ id: 'MeResponse' });
export type MeResponse = z.infer<typeof MeResponse>;

export const HealthResponse = z
  .object({ status: z.literal('ok'), environment: z.string(), contractsVersion: z.string(), at: IsoTimestamp })
  .meta({ id: 'HealthResponse' });
export type HealthResponse = z.infer<typeof HealthResponse>;

export const AsnListResponse = z.object({ items: z.array(AsnInfo) }).meta({ id: 'AsnListResponse' });
export type AsnListResponse = z.infer<typeof AsnListResponse>;

export const CampaignListResponse = z.object({ items: z.array(Campaign) }).meta({ id: 'CampaignListResponse' });
export type CampaignListResponse = z.infer<typeof CampaignListResponse>;

export const CampaignDetailResponse = z
  .object({ campaign: Campaign, regions: z.array(Region) })
  .meta({ id: 'CampaignDetailResponse' });
export type CampaignDetailResponse = z.infer<typeof CampaignDetailResponse>;

export const MeshCellState = z
  .enum(['unchanged', 'path_shifted', 'degraded', 'unreachable', 'no_data', 'learning'])
  .meta({ id: 'MeshCellState' });
export type MeshCellState = z.infer<typeof MeshCellState>;

export const MeshCell = z
  .object({
    sourceId: Id,
    targetId: Id,
    state: MeshCellState,
    sampleId: RowId.nullable(),
    measuredAt: IsoTimestamp.nullable(),
    lossPct: z.number().nullable(),
    rttAvgMs: z.number().nullable(),
    /**
     * Whether the latest sample's AS path contains the cell's region ASN: true when it does,
     * false when it does not, null when there is no reached sample with an AS path.
     */
    onRegionAsn: z.boolean().nullable(),
  })
  .meta({ id: 'MeshCell' });
export type MeshCell = z.infer<typeof MeshCell>;

export const MeshResponse = z
  .object({
    campaignId: Id,
    at: IsoTimestamp,
    sources: z.array(Source),
    targets: z.array(Target),
    regions: z.array(Region),
    cells: z.array(MeshCell),
  })
  .meta({ id: 'MeshResponse' });
export type MeshResponse = z.infer<typeof MeshResponse>;

export const TimelinePoint = z
  .object({
    t: IsoTimestamp,
    sampleId: RowId,
    status: Sample.shape.status,
    pathId: RowId.nullable(),
    asHash: z.string().nullable(),
    reached: z.boolean().nullable(),
    lossPct: z.number().nullable(),
    rttAvgMs: z.number().nullable(),
  })
  .meta({ id: 'TimelinePoint' });
export type TimelinePoint = z.infer<typeof TimelinePoint>;

export const UpdateBucketSchema = z
  .object({ at: IsoTimestamp, announcements: z.number().int().min(0), withdrawals: z.number().int().min(0) })
  .meta({ id: 'UpdateBucket' });

export const Resolution = z.enum(['raw', '5m', '1h']).meta({ id: 'Resolution' });
export type Resolution = z.infer<typeof Resolution>;

export const TimelineResponse = z
  .object({
    regionId: Id,
    from: IsoTimestamp,
    to: IsoTimestamp,
    resolution: Resolution,
    window: z.object({ start: IsoTimestamp, end: IsoTimestamp }),
    bgpLane: z.object({
      states: z.array(BgpState),
      updateBuckets: z.array(UpdateBucketSchema),
      gaps: z.array(CoverageGap),
    }),
    sourceLanes: z.array(
      z.object({ sourceId: Id, targetId: Id, points: z.array(TimelinePoint), gaps: z.array(CoverageGap) }),
    ),
    events: z.array(Event),
    /** Present when the response was truncated by caps. */
    truncated: z.boolean(),
  })
  .meta({ id: 'TimelineResponse' });
export type TimelineResponse = z.infer<typeof TimelineResponse>;

export const SamplePathResponse = z
  .object({ sample: Sample, path: Path.nullable() })
  .meta({ id: 'SamplePathResponse' });
export type SamplePathResponse = z.infer<typeof SamplePathResponse>;

export const AsBlock = z
  .object({ asn: Asn.nullable(), asnName: z.string().nullable(), ttls: z.array(z.number().int()) })
  .meta({ id: 'AsBlock' });
export type AsBlock = z.infer<typeof AsBlock>;

export const EventPathsResponse = z
  .object({
    event: Event,
    before: Path.nullable(),
    after: Path.nullable(),
    diff: z.object({
      blocksBefore: z.array(AsBlock),
      blocksAfter: z.array(AsBlock),
      addedAsns: z.array(Asn),
      removedAsns: z.array(Asn),
    }),
  })
  .meta({ id: 'EventPathsResponse' });
export type EventPathsResponse = z.infer<typeof EventPathsResponse>;

export const AsPathsResponse = z
  .object({
    prefix: Cidr,
    from: IsoTimestamp,
    to: IsoTimestamp,
    nodes: z.array(z.object({ id: z.string(), asn: Asn })),
    links: z.array(z.object({ source: z.string(), target: z.string(), value: z.number().int().positive() })),
  })
  .meta({ id: 'AsPathsResponse' });
export type AsPathsResponse = z.infer<typeof AsPathsResponse>;

export const IncidentPage = pageOf(Incident).meta({ id: 'IncidentPage' });
export type IncidentPage = z.infer<typeof IncidentPage>;

export const IncidentDetailResponse = z
  .object({ incident: Incident, events: z.array(Event) })
  .meta({ id: 'IncidentDetailResponse' });
export type IncidentDetailResponse = z.infer<typeof IncidentDetailResponse>;

export const ReportDraftResponse = z.object({ draft: ReportDraft }).meta({ id: 'ReportDraftResponse' });
export type ReportDraftResponse = z.infer<typeof ReportDraftResponse>;

export const ReportResponse = z
  .object({
    regionId: Id,
    window: z.object({ start: IsoTimestamp, end: IsoTimestamp }),
    prefixes: z.array(
      z.object({
        prefix: Cidr,
        /** First time the region ASN was seen in an AS_PATH for this prefix. */
        flipAt: IsoTimestamp.nullable(),
        /** First time peer share of the new path reached full visibility. */
        fullVisibilityAt: IsoTimestamp.nullable(),
      }),
    ),
    impactedSources: z.array(AffectedSource),
    incidents: z.array(Incident),
    complete: z.boolean(),
  })
  .meta({ id: 'ReportResponse' });
export type ReportResponse = z.infer<typeof ReportResponse>;

/* ---------- campaign ASN announcements (1.9.0) ---------- */

/**
 * announcing: some watched prefix is announced with the ASN in its AS_PATH at its latest poll;
 * withdrawn: seen before, on no prefix now; not_seen: never seen.
 */
export const AnnouncementStatus = z.enum(['announcing', 'withdrawn', 'not_seen']).meta({ id: 'AnnouncementStatus' });
export type AnnouncementStatus = z.infer<typeof AnnouncementStatus>;

export const AsnAnnouncement = z
  .object({
    asn: Asn,
    regionId: Id,
    regionName: z.string(),
    window: z.object({ start: IsoTimestamp, end: IsoTimestamp }),
    status: AnnouncementStatus,
    /** Earliest sighting on any prefix; null when never seen. */
    firstSeenAt: IsoTimestamp.nullable(),
    /** Latest sighting on any prefix; null when never seen. */
    lastSeenAt: IsoTimestamp.nullable(),
    /**
     * Prefixes the ASN has been seen on, still-announced first, then newest lastSeenAt first.
     * `watched` is false when the prefix has left the active watch list; such a sighting no
     * longer counts as announced even when goneAt is null (nothing polls it any more).
     */
    prefixes: z.array(AsnSighting.omit({ asn: true }).extend({ watched: z.boolean() })),
  })
  .meta({ id: 'AsnAnnouncement' });
export type AsnAnnouncement = z.infer<typeof AsnAnnouncement>;

export const AsnAnnouncementsResponse = z
  .object({
    campaignId: Id,
    at: IsoTimestamp,
    /** Region ASNs with status announcing. Drives the alert flag on the tab. */
    announcingCount: z.number().int().min(0),
    /** Newest liveSince among announcing prefixes; lets a client tell new (or re-) announcements apart. */
    latestFirstSeenAt: IsoTimestamp.nullable(),
    /** One per enabled region: announcing first, then by window start. */
    items: z.array(AsnAnnouncement),
    /** True when more sightings existed than one response reads. */
    truncated: z.boolean(),
  })
  .meta({ id: 'AsnAnnouncementsResponse' });
export type AsnAnnouncementsResponse = z.infer<typeof AsnAnnouncementsResponse>;

/* ---------- admin ---------- */

export const ModulesResponse = z.object({ modules: z.array(ResourceDefinition) }).meta({ id: 'ModulesResponse' });
export type ModulesResponse = z.infer<typeof ModulesResponse>;

export const Override = z.object({ reason: z.string().min(3) }).meta({ id: 'Override' });

export const TargetCreateRequest = z
  .object({
    host: z.string().min(1).max(253),
    regionId: Id,
    probeType: ProbeType.optional(),
    protocol: ProbeProtocol.optional(),
    port: Port.nullable().optional(),
    enabled: z.boolean().optional(),
    label: z.string().nullable().optional(),
    notes: z.string().nullable().optional(),
    override: Override.optional(),
  })
  .meta({ id: 'TargetCreateRequest' });
export type TargetCreateRequest = z.infer<typeof TargetCreateRequest>;

export const TargetUpdateRequest = TargetCreateRequest.partial().meta({ id: 'TargetUpdateRequest' });
export type TargetUpdateRequest = z.infer<typeof TargetUpdateRequest>;

export const TargetPage = pageOf(Target).meta({ id: 'TargetPage' });
export type TargetPage = z.infer<typeof TargetPage>;

export const DeleteResponse = z.object({ outcome: z.enum(['deleted', 'retired']) }).meta({ id: 'DeleteResponse' });
export type DeleteResponse = z.infer<typeof DeleteResponse>;

export const TestAcceptedResponse = z.object({ requestId: Id }).meta({ id: 'TestAcceptedResponse' });
export type TestAcceptedResponse = z.infer<typeof TestAcceptedResponse>;

export const TestResultResponse = z
  .object({ requestId: Id, status: z.enum(['pending', 'finished', 'failed']), samples: z.array(Sample) })
  .meta({ id: 'TestResultResponse' });
export type TestResultResponse = z.infer<typeof TestResultResponse>;

export const AuditPage = pageOf(AuditEntry).meta({ id: 'AuditPage' });
export type AuditPage = z.infer<typeof AuditPage>;

export const SettingsResponse = z.object({ items: z.array(Setting) }).meta({ id: 'SettingsResponse' });
export type SettingsResponse = z.infer<typeof SettingsResponse>;

export const SettingPutRequest = z.object({ value: Json }).meta({ id: 'SettingPutRequest' });
export type SettingPutRequest = z.infer<typeof SettingPutRequest>;

export const ConfigDocument = z
  .object({
    version: z.literal(1),
    exportedAt: IsoTimestamp,
    resources: z.record(z.string(), z.array(z.record(z.string(), Json))),
    settings: z.array(Setting),
  })
  .meta({ id: 'ConfigDocument' });
export type ConfigDocument = z.infer<typeof ConfigDocument>;

export const ImportResponse = z
  .object({ imported: z.record(z.string(), z.number().int().min(0)), settings: z.number().int().min(0) })
  .meta({ id: 'ImportResponse' });
export type ImportResponse = z.infer<typeof ImportResponse>;

export const ResourcePage = pageOf(z.record(z.string(), Json)).meta({ id: 'ResourcePage' });
export const ResourceRowSchema = z.record(z.string(), Json).meta({ id: 'ResourceRow' });

export { Cursor };

/** Single target response (the Target schema). */
export const TargetCreateResponse = () => Target;
/** Single setting response (the Setting schema). */
export const SettingResponse = () => Setting;
