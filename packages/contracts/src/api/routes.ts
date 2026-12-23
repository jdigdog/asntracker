import { z } from 'zod';
import { Cidr, Cursor, Id, IsoTimestamp } from '../common';
import { AuditAction } from '../domain/audit';
import { IncidentStatus } from '../domain/incident';
import { TargetState } from '../domain/target';
import * as ex from './examples';
import * as S from './schemas';

/**
 * The route table. openapi/openapi.json is generated from it (npm run openapi:build) and a
 * test fails when the committed file is stale. Every response has an example that must parse
 * with its schema.
 */

export type HttpMethod = 'get' | 'post' | 'put' | 'patch' | 'delete';

export interface RouteParam {
  name: string;
  in: 'path' | 'query';
  required: boolean;
  schema: z.ZodType;
  description: string;
}

export interface RouteResponse {
  description: string;
  schema: z.ZodType;
  example: unknown;
}

export interface RouteSpec {
  method: HttpMethod;
  path: string;
  operationId: string;
  summary: string;
  /** Requires the admin role. Every route requires a valid Access token. */
  admin: boolean;
  params: RouteParam[];
  requestBody?: { schema: z.ZodType; example: unknown };
  responses: Record<number, RouteResponse>;
}

const ok = <T extends z.ZodType>(description: string, schema: T, example: z.input<T>): RouteResponse => ({
  description,
  schema,
  example,
});

const err = (code: (typeof S.ERROR_CODES)[number], message: string, description: string): RouteResponse => ({
  description,
  schema: S.ErrorResponse,
  example: { error: { code, message } },
});

const path = (name: string, description: string, schema: z.ZodType = Id): RouteParam => ({
  name,
  in: 'path',
  required: true,
  schema,
  description,
});
const query = (name: string, description: string, schema: z.ZodType, required = false): RouteParam => ({
  name,
  in: 'query',
  required,
  schema,
  description,
});

const limitParam = query('limit', 'Page size; capped by api.max_page_size.', z.coerce.number().int().min(1).max(500));
const cursorParam = query('cursor', 'Opaque cursor from the previous page.', Cursor);
const fromParam = (required: boolean) => query('from', 'Range start (UTC).', IsoTimestamp, required);
const toParam = (required: boolean) => query('to', 'Range end (UTC). Range length is capped by api.max_range_hours.', IsoTimestamp, required);

const E401 = err('unauthenticated', 'missing or invalid Access token', 'No valid Access token.');
const E403 = err('forbidden', 'admin role required', 'Caller lacks the admin role.');
const E404 = err('not_found', 'not found', 'No such resource.');
const E400 = err('bad_request', 'invalid query parameter: at', 'Invalid parameters.');
const E400R = err('range_too_large', 'range exceeds 168 hours', 'Time range exceeds api.max_range_hours.');
const E422 = err('validation_failed', 'host: address outside published ranges; set override with a reason', 'Body failed validation.');

const exTimeline: z.input<typeof S.TimelineResponse> = {
  regionId: ex.exampleRegion.id,
  from: '2027-01-09T16:00:00Z',
  to: '2027-01-09T20:00:00Z',
  resolution: 'raw',
  window: { start: ex.exampleRegion.windowStart, end: ex.exampleRegion.windowEnd },
  bgpLane: {
    states: [ex.exampleBgpState],
    updateBuckets: [{ at: '2027-01-09T17:03:00Z', announcements: 42, withdrawals: 3 }],
    gaps: [],
  },
  sourceLanes: [
    {
      sourceId: ex.exampleSource.id,
      targetId: ex.exampleTarget.id,
      points: [
        { t: '2027-01-09T17:02:31Z', sampleId: 1001, status: 'ok', pathId: 17, asHash: ex.examplePath.asHash, reached: true, lossPct: 0, rttAvgMs: 10.4 },
      ],
      gaps: [],
    },
  ],
  events: [ex.exampleEvent],
  truncated: false,
};

export const ROUTES: RouteSpec[] = [
  /* ----- read routes ----- */
  {
    method: 'get', path: '/api/health', operationId: 'getHealth', summary: 'Liveness and versions.', admin: false, params: [],
    responses: { 200: ok('Healthy.', S.HealthResponse, { status: 'ok', environment: 'staging', contractsVersion: '1.1.0', at: '2027-01-09T17:00:00Z' }) },
  },
  {
    method: 'get', path: '/api/me', operationId: 'getMe', summary: 'The caller and their role.', admin: false, params: [],
    responses: { 200: ok('Caller.', S.MeResponse, { user: 'viewer@example.net', role: 'viewer' }), 401: E401 },
  },
  {
    method: 'get', path: '/api/campaigns', operationId: 'listCampaigns', summary: 'All campaigns.', admin: false, params: [],
    responses: { 200: ok('Campaigns.', S.CampaignListResponse, { items: [ex.exampleCampaign] }), 401: E401 },
  },
  {
    method: 'get', path: '/api/campaigns/{campaignId}', operationId: 'getCampaign', summary: 'A campaign with its regions and windows.', admin: false,
    params: [path('campaignId', 'Campaign id.')],
    responses: { 200: ok('Campaign.', S.CampaignDetailResponse, { campaign: ex.exampleCampaign, regions: [ex.exampleRegion] }), 401: E401, 404: E404 },
  },
  {
    method: 'get', path: '/api/asns', operationId: 'listAsns',
    summary: 'Names and campaign roles for up to 100 ASNs, for labelling. Names may be null until known.', admin: false,
    params: [
      query('campaignId', 'Campaign id; roles are relative to it.', Id, true),
      query('asns', 'Comma-separated ASNs, at most 100.', z.string().regex(/^\d{1,10}(,\d{1,10}){0,99}$/), true),
    ],
    responses: {
      200: ok('ASN directory entries, in request order, one per distinct ASN.', S.AsnListResponse, {
        items: [
          { asn: ex.exampleRegion.asn, name: 'EXAMPLE-REGION-NET', role: 'region' },
          { asn: 64496, name: null, role: 'other' },
        ],
      }),
      400: E400, 401: E401,
    },
  },
  {
    method: 'get', path: '/api/asn-announcements', operationId: 'getAsnAnnouncements',
    summary: 'Where each region ASN of the campaign is announced now and has been, from the route poller. A sighting counts as announced only while its prefix is on the active watch list.', admin: false,
    params: [query('campaignId', 'Campaign id.', Id, true)],
    responses: {
      200: ok('One entry per enabled region, announcing first.', S.AsnAnnouncementsResponse, {
        campaignId: ex.exampleCampaign.id,
        at: '2027-01-09T17:10:00Z',
        announcingCount: 1,
        latestFirstSeenAt: '2027-01-09T17:03:00Z',
        items: [
          {
            asn: ex.exampleRegion.asn,
            regionId: ex.exampleRegion.id,
            regionName: ex.exampleRegion.name,
            window: { start: ex.exampleRegion.windowStart, end: ex.exampleRegion.windowEnd },
            status: 'announcing',
            firstSeenAt: '2027-01-09T17:03:00Z',
            lastSeenAt: '2027-01-09T17:09:00Z',
            prefixes: [
              {
                prefix: '192.0.2.0/24',
                regionId: ex.exampleRegion.id,
                firstSeenAt: '2027-01-09T17:03:00Z',
                liveSince: '2027-01-09T17:03:00Z',
                lastSeenAt: '2027-01-09T17:09:00Z',
                asOrigin: true,
                everAsOrigin: true,
                peerShare: 0.82,
                goneAt: null,
                watched: true,
              },
            ],
          },
        ],
        truncated: false,
      }),
      400: E400, 401: E401, 404: E404,
    },
  },
  {
    method: 'get', path: '/api/mesh', operationId: 'getMesh', summary: 'Source x target state at an instant.', admin: false,
    params: [query('campaignId', 'Campaign id.', Id, true), query('at', 'Instant (UTC); defaults to now.', IsoTimestamp)],
    responses: {
      200: ok('Mesh state.', S.MeshResponse, {
        campaignId: ex.exampleCampaign.id,
        at: '2027-01-09T17:05:00Z',
        sources: [ex.exampleSource],
        targets: [ex.exampleTarget],
        regions: [ex.exampleRegion],
        cells: [{ sourceId: ex.exampleSource.id, targetId: ex.exampleTarget.id, state: 'path_shifted', sampleId: 1001, measuredAt: '2027-01-09T17:02:31Z', lossPct: 0, rttAvgMs: 10.4, onRegionAsn: true }],
      }),
      400: E400, 401: E401,
    },
  },
  {
    method: 'get', path: '/api/regions/{regionId}/timeline', operationId: 'getRegionTimeline', summary: 'BGP lane and one lane per source for a region.', admin: false,
    params: [
      path('regionId', 'Region id.'),
      fromParam(true),
      toParam(true),
      query('resolution', 'raw, 5m or 1h. Ranges over 30 days are served from hourly rollups.', S.Resolution),
    ],
    responses: { 200: ok('Timeline.', S.TimelineResponse, exTimeline), 400: E400R, 401: E401, 404: E404 },
  },
  {
    method: 'get', path: '/api/samples/{sampleId}/path', operationId: 'getSamplePath', summary: 'A sample and its hop path.', admin: false,
    params: [path('sampleId', 'Sample id.', z.coerce.number().int().positive())],
    responses: { 200: ok('Sample and path.', S.SamplePathResponse, { sample: ex.exampleSample, path: ex.examplePath }), 401: E401, 404: E404 },
  },
  {
    method: 'get', path: '/api/events/{eventId}/paths', operationId: 'getEventPaths', summary: 'Before-and-after path pair for an event.', admin: false,
    params: [path('eventId', 'Event id.')],
    responses: {
      200: ok('Path pair.', S.EventPathsResponse, {
        event: ex.exampleEvent,
        before: { ...ex.examplePath, id: 12, asHash: '0123456789abcdef0123456789abcdef' },
        after: ex.examplePath,
        diff: {
          blocksBefore: [{ asn: 64501, asnName: 'Example Access Network', ttls: [1] }, { asn: 64502, asnName: 'Example Transit', ttls: [2] }, { asn: 64496, asnName: 'Example Upstream', ttls: [4] }],
          blocksAfter: [{ asn: 64501, asnName: 'Example Access Network', ttls: [1] }, { asn: 64502, asnName: 'Example Transit', ttls: [2] }, { asn: 64500, asnName: 'Example Region Network', ttls: [4] }],
          addedAsns: [64500],
          removedAsns: [64496],
        },
      }),
      401: E401, 404: E404,
    },
  },
  {
    method: 'get', path: '/api/bgp/as-paths', operationId: 'getAsPaths', summary: 'AS_PATH Sankey data for a prefix around an instant.', admin: false,
    params: [query('prefix', 'Prefix in CIDR notation.', Cidr, true), fromParam(true), toParam(true)],
    responses: {
      200: ok('Sankey nodes and links.', S.AsPathsResponse, {
        prefix: '192.0.2.0/24', from: '2027-01-09T17:00:00Z', to: '2027-01-09T17:10:00Z',
        nodes: [{ id: '0:64501', asn: 64501 }, { id: '1:64500', asn: 64500 }, { id: '2:64496', asn: 64496 }],
        links: [{ source: '0:64501', target: '1:64500', value: 30 }, { source: '1:64500', target: '2:64496', value: 30 }],
      }),
      400: E400R, 401: E401,
    },
  },
  {
    method: 'get', path: '/api/incidents', operationId: 'listIncidents', summary: 'Incidents, newest first.', admin: false,
    params: [
      query('campaignId', 'Campaign id.', Id),
      query('regionId', 'Region id.', Id),
      query('status', 'open or closed.', IncidentStatus),
      fromParam(false), toParam(false), cursorParam, limitParam,
    ],
    responses: { 200: ok('A page of incidents.', S.IncidentPage, { items: [ex.exampleIncident], nextCursor: null }), 400: E400, 401: E401 },
  },
  {
    method: 'get', path: '/api/incidents/{incidentId}', operationId: 'getIncident', summary: 'An incident with its events.', admin: false,
    params: [path('incidentId', 'Incident id.')],
    responses: { 200: ok('Incident.', S.IncidentDetailResponse, { incident: ex.exampleIncident, events: [ex.exampleEvent] }), 401: E401, 404: E404 },
  },
  {
    method: 'get', path: '/api/regions/{regionId}/report', operationId: 'getRegionReport', summary: 'Post-window report data for a region.', admin: false,
    params: [path('regionId', 'Region id.')],
    responses: {
      200: ok('Report data.', S.ReportResponse, {
        regionId: ex.exampleRegion.id,
        window: { start: ex.exampleRegion.windowStart, end: ex.exampleRegion.windowEnd },
        prefixes: [{ prefix: '192.0.2.0/24', flipAt: '2027-01-09T17:03:00Z', fullVisibilityAt: '2027-01-09T17:09:00Z' }],
        impactedSources: ex.exampleSummary.sourcesAffected,
        incidents: [ex.exampleIncident],
        complete: true,
      }),
      401: E401, 404: E404,
    },
  },

  {
    method: 'get', path: '/api/regions/{regionId}/report/draft', operationId: 'getRegionReportDraft',
    summary: "The post-window report draft for the region's current window. 404 until the ai module has written it.", admin: false,
    params: [path('regionId', 'Region id.')],
    responses: { 200: ok('Report draft.', S.ReportDraftResponse, { draft: ex.exampleReportDraft }), 401: E401, 404: E404 },
  },

  /* ----- admin routes ----- */
  {
    method: 'get', path: '/api/admin/_modules', operationId: 'listAdminModules', summary: 'Registered admin resources and their field schemas.', admin: true, params: [],
    responses: { 200: ok('Resource definitions.', S.ModulesResponse, { modules: [ex.exampleTargetsResource] }), 401: E401, 403: E403 },
  },
  {
    method: 'post', path: '/api/admin/report-drafts/{regionId}/approve', operationId: 'approveReportDraft',
    summary: "Approve the region's current report draft. Sets status, approvedBy (the caller) and approvedAt; audited. Approving twice is a no-op.", admin: true,
    params: [path('regionId', 'Region id.')],
    responses: {
      200: ok('The approved draft.', S.ReportDraftResponse, { draft: { ...ex.exampleReportDraft, status: 'approved', approvedBy: 'admin@example.net', approvedAt: '2027-01-11T09:00:00Z' } }),
      401: E401, 403: E403, 404: E404,
    },
  },
  {
    method: 'get', path: '/api/admin/targets', operationId: 'listTargets', summary: 'List targets.', admin: true,
    params: [query('regionId', 'Region id.', Id), query('state', 'Target state.', TargetState), cursorParam, limitParam],
    responses: { 200: ok('A page of targets.', S.TargetPage, { items: [ex.exampleTarget], nextCursor: null }), 401: E401, 403: E403 },
  },
  {
    method: 'post', path: '/api/admin/targets', operationId: 'createTarget', summary: 'Create a target. New targets start in learning.', admin: true, params: [],
    requestBody: { schema: S.TargetCreateRequest, example: { host: 'probe-target.example.net', regionId: ex.exampleRegion.id, protocol: 'TCP', port: 3478 } satisfies z.input<typeof S.TargetCreateRequest> },
    responses: { 201: ok('Created.', S.TargetCreateResponse(), { ...ex.exampleTarget, state: 'learning' }), 401: E401, 403: E403, 422: E422 },
  },
  {
    method: 'get', path: '/api/admin/targets/{targetId}', operationId: 'getTarget', summary: 'Get a target.', admin: true,
    params: [path('targetId', 'Target id.')],
    responses: { 200: ok('Target.', S.TargetCreateResponse(), ex.exampleTarget), 401: E401, 403: E403, 404: E404 },
  },
  {
    method: 'patch', path: '/api/admin/targets/{targetId}', operationId: 'updateTarget',
    summary: 'Update a target. Changing host, protocol or port opens a new baseline and writes a TARGET_CHANGED marker.', admin: true,
    params: [path('targetId', 'Target id.')],
    requestBody: { schema: S.TargetUpdateRequest, example: { port: 5061 } satisfies z.input<typeof S.TargetUpdateRequest> },
    responses: { 200: ok('Updated.', S.TargetCreateResponse(), { ...ex.exampleTarget, port: 5061, baselineEpoch: 1 }), 401: E401, 403: E403, 404: E404, 422: E422 },
  },
  {
    method: 'delete', path: '/api/admin/targets/{targetId}', operationId: 'deleteTarget', summary: 'Retire a target that has samples; remove one that has none.', admin: true,
    params: [path('targetId', 'Target id.')],
    responses: { 200: ok('Outcome.', S.DeleteResponse, { outcome: 'retired' }), 401: E401, 403: E403, 404: E404 },
  },
  {
    method: 'post', path: '/api/admin/targets/{targetId}/test', operationId: 'testTarget', summary: 'Enqueue a one-off measurement from three sources.', admin: true,
    params: [path('targetId', 'Target id.')],
    responses: { 202: ok('Accepted; poll the result route.', S.TestAcceptedResponse, { requestId: 'req-0001' }), 401: E401, 403: E403, 404: E404 },
  },
  {
    method: 'get', path: '/api/admin/targets/{targetId}/test/{requestId}', operationId: 'getTargetTest', summary: 'Result of a one-off test measurement.', admin: true,
    params: [path('targetId', 'Target id.'), path('requestId', 'Request id from the test route.')],
    responses: { 200: ok('Test status and samples.', S.TestResultResponse, { requestId: 'req-0001', status: 'finished', samples: [{ ...ex.exampleSample, mode: 'adhoc' }] }), 401: E401, 403: E403, 404: E404 },
  },
  {
    method: 'get', path: '/api/admin/audit-log', operationId: 'listAuditLog', summary: 'Audit log, newest first. Read-only.', admin: true,
    params: [query('user', 'Filter by user.', z.string()), query('resource', 'Filter by resource.', z.string()), query('action', 'Filter by action.', AuditAction), fromParam(false), toParam(false), cursorParam, limitParam],
    responses: { 200: ok('A page of audit entries.', S.AuditPage, { items: [ex.exampleAudit], nextCursor: null }), 401: E401, 403: E403 },
  },
  {
    method: 'get', path: '/api/admin/settings', operationId: 'listSettings', summary: 'All settings.', admin: true, params: [],
    responses: { 200: ok('Settings.', S.SettingsResponse, { items: [ex.exampleSetting] }), 401: E401, 403: E403 },
  },
  {
    method: 'put', path: '/api/admin/settings/{key}', operationId: 'putSetting', summary: 'Set one setting. The value is validated against the key schema.', admin: true,
    params: [path('key', 'Setting key.', z.string())],
    requestBody: { schema: S.SettingPutRequest, example: { value: 3 } },
    responses: { 200: ok('Stored.', S.SettingResponse(), { ...ex.exampleSetting, value: 3, updatedBy: 'admin@example.net', updatedAt: '2026-12-20T10:00:00Z' }), 401: E401, 403: E403, 422: E422 },
  },
  {
    method: 'get', path: '/api/admin/config/export', operationId: 'exportConfig', summary: 'All admin tables and settings as one document.', admin: true, params: [],
    responses: {
      200: ok('Config document.', S.ConfigDocument, { version: 1, exportedAt: '2026-12-20T10:00:00Z', resources: { targets: [{ id: ex.exampleTarget.id, host: ex.exampleTarget.host }] }, settings: [ex.exampleSetting] }),
      401: E401, 403: E403,
    },
  },
  {
    method: 'post', path: '/api/admin/config/import', operationId: 'importConfig', summary: 'Validate and import a config document.', admin: true, params: [],
    requestBody: { schema: S.ConfigDocument, example: { version: 1, exportedAt: '2026-12-20T10:00:00Z', resources: { targets: [] }, settings: [] } },
    responses: { 200: ok('Imported counts.', S.ImportResponse, { imported: { targets: 0 }, settings: 0 }), 401: E401, 403: E403, 422: E422 },
  },
  {
    method: 'get', path: '/api/admin/{resource}', operationId: 'listResource', summary: 'Generic list for any registered admin resource (see _modules).', admin: true,
    params: [path('resource', 'Resource name.', z.string()), cursorParam, limitParam],
    responses: { 200: ok('A page of rows.', S.ResourcePage, { items: [{ id: ex.exampleTarget.id, host: ex.exampleTarget.host }], nextCursor: null }), 401: E401, 403: E403, 404: E404 },
  },
];
