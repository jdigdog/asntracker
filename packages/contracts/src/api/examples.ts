import type { AuditEntry } from '../domain/audit';
import type { BgpState } from '../domain/bgp';
import type { Campaign } from '../domain/campaign';
import type { Event } from '../domain/event';
import type { Incident, IncidentSummary } from '../domain/incident';
import type { Path } from '../domain/path';
import type { Region } from '../domain/region';
import type { ReportDraft } from '../domain/report';
import type { Sample } from '../domain/sample';
import type { Setting } from '../domain/settings';
import type { Source } from '../domain/source';
import type { Target } from '../domain/target';
import type { ResourceDefinition } from '../admin/resource';

/**
 * Example objects for the route spec. They use documentation values only (RFC 5398 ASNs,
 * RFC 5737 addresses, example.net hosts) so no real region, ASN or host appears in code.
 */

export const exampleCampaign: Campaign = {
  id: 'campaign-example',
  name: 'Example migration campaign',
  publishedRanges: [{ scope: 'commercial', prefix: '192.0.2.0/24' }],
  excludedSourceAsns: [64511],
  defaultProbe: { type: 'mtr', protocol: 'TCP', port: 3478 },
  notes: [],
  createdAt: '2026-12-18T00:00:00Z',
};

export const exampleRegion: Region = {
  id: 'campaign-example:zz-test-1',
  campaignId: 'campaign-example',
  name: 'Region A',
  awsRegion: 'zz-test-1',
  asn: 64500,
  windowStart: '2027-01-09T17:00:00Z',
  windowEnd: '2027-01-09T19:00:00Z',
  enabled: true,
};

export const exampleTarget: Target = {
  id: 'campaign-example:probe-target.example.net:tcp:3478',
  campaignId: 'campaign-example',
  regionId: exampleRegion.id,
  host: 'probe-target.example.net',
  probeType: 'mtr',
  protocol: 'TCP',
  port: 3478,
  enabled: true,
  state: 'active',
  label: 'Region A target',
  notes: null,
  overrideReason: null,
  baselineEpoch: 0,
  stateChangedAt: '2026-12-19T00:00:00Z',
  createdAt: '2026-12-18T00:00:00Z',
  updatedAt: '2026-12-19T00:00:00Z',
};

export const exampleSource: Source = {
  id: 'campaign-example:metro-a',
  campaignId: 'campaign-example',
  metro: 'Metro A',
  country: 'ZZ',
  asn: 64501,
  networkName: 'Example Access Network',
  type: 'eyeball',
  fallbackFor: null,
  rank: 0,
  regionId: exampleRegion.id,
  enabled: true,
  lastProbe: { asn: 64501, city: 'Metro A', country: 'ZZ', network: 'Example Access Network', at: '2027-01-09T16:58:00Z' },
};

export const examplePath: Path = {
  id: 17,
  ipHash: '5f1c3a9e2b7d4c6f8a0b1c2d3e4f5a6b',
  asHash: '9a8b7c6d5e4f30211234567890abcdef',
  hopCount: 4,
  firstSeenAt: '2027-01-09T17:02:00Z',
  enrichedAt: '2027-01-09T17:02:05Z',
  hops: [
    { ttl: 1, answered: true, address: '203.0.113.1', hostname: null, asn: 64501, asnName: 'Example Access Network', sent: 10, received: 10, lossPct: 0, rttBestMs: 0.8, rttAvgMs: 1.1, rttWorstMs: 2.0 },
    { ttl: 2, answered: true, address: '203.0.113.9', hostname: null, asn: 64502, asnName: 'Example Transit', sent: 10, received: 10, lossPct: 0, rttBestMs: 4.2, rttAvgMs: 4.9, rttWorstMs: 6.3 },
    { ttl: 3, answered: false, address: null, hostname: null, asn: null, asnName: null, sent: 10, received: 0, lossPct: null, rttBestMs: null, rttAvgMs: null, rttWorstMs: null },
    { ttl: 4, answered: true, address: '192.0.2.10', hostname: 'probe-target.example.net', asn: 64500, asnName: 'Example Region Network', sent: 10, received: 10, lossPct: 0, rttBestMs: 9.8, rttAvgMs: 10.4, rttWorstMs: 12.1 },
  ],
};

export const exampleSample: Sample = {
  id: 1001,
  measurementId: 'm-0001',
  sourceId: exampleSource.id,
  targetId: exampleTarget.id,
  regionId: exampleRegion.id,
  mode: 'window',
  scheduledAt: '2027-01-09T17:02:00Z',
  measuredAt: '2027-01-09T17:02:31Z',
  status: 'ok',
  pathId: examplePath.id,
  resolvedAddress: '192.0.2.10',
  reached: true,
  lossPct: 0,
  rttAvgMs: 10.4,
  rttWorstMs: 12.1,
  probe: { asn: 64501, city: 'Metro A', country: 'ZZ', network: 'Example Access Network' },
  rawKey: 'probe/2027/01/09/m-0001.json',
};

export const exampleBgpState: BgpState = {
  id: 501,
  prefix: '192.0.2.0/24',
  regionId: exampleRegion.id,
  polledAt: '2027-01-09T17:05:00Z',
  origins: [{ asn: 64496, peerShare: 1 }],
  distinctPathCount: 12,
  peerCount: 40,
  collectorCount: 8,
  campaignAsnPresent: true,
  campaignAsnsSeen: [64500],
  rawKey: 'bgp/2027/01/09/501.json',
};

export const exampleEvent: Event = {
  id: 'evt-as-path-shift-0001',
  campaignId: 'campaign-example',
  type: 'AS_PATH_SHIFT',
  severity: 'medium',
  regionId: exampleRegion.id,
  sourceId: exampleSource.id,
  targetId: exampleTarget.id,
  prefix: null,
  occurredAt: '2027-01-09T17:04:31Z',
  detectedAt: '2027-01-09T17:04:40Z',
  before: { kind: 'path', id: 12 },
  after: { kind: 'path', id: 17 },
  detail: { asPathBefore: [64501, 64502, 64496], asPathAfter: [64501, 64502, 64500] },
  incidentId: 'inc-0001',
  ruleVersion: 1,
};

export const exampleSummary: IncidentSummary = {
  incidentId: 'inc-0001',
  campaignId: 'campaign-example',
  region: { id: exampleRegion.id, name: 'Region A', asn: 64500 },
  window: { start: '2027-01-09T17:00:00Z', end: '2027-01-09T19:00:00Z' },
  openedAt: '2027-01-09T17:03:00Z',
  closedAt: '2027-01-09T17:20:00Z',
  durationMinutes: 17,
  anchorEventId: 'evt-origin-change-0001',
  prefixes: ['192.0.2.0/24'],
  originsBefore: [64496],
  originsAfter: [64496],
  campaignAsnFirstSeenAt: '2027-01-09T17:03:00Z',
  visibility: { peerShareBefore: 1, peerShareAfter: 1 },
  sourcesAffected: [{ sourceId: exampleSource.id, metro: 'Metro A', eventTypes: ['AS_PATH_SHIFT'], peakLossPct: 0, durationMinutes: 0 }],
  peakLossPct: 0,
  eventCounts: { ORIGIN_CHANGE: 1, AS_PATH_SHIFT: 1 },
  impactObserved: false,
};

export const exampleIncident: Incident = {
  id: 'inc-0001',
  campaignId: 'campaign-example',
  regionId: exampleRegion.id,
  status: 'closed',
  openedAt: '2027-01-09T17:03:00Z',
  closedAt: '2027-01-09T17:20:00Z',
  anchorEventId: 'evt-origin-change-0001',
  summary: exampleSummary,
  narrative: 'At 17:03 UTC the region ASN appeared in the AS_PATH for 192.0.2.0/24. One source moved to the new path. No impact observed.',
  narrativeStatus: 'generated',
  narrativeInput: exampleSummary,
  narrativeModel: 'example-model',
  promptVersion: 'v1',
};

export const exampleSetting: Setting = {
  key: 'detect.loss.p95_plus_points',
  value: 2,
  updatedAt: '2026-12-18T00:00:00Z',
  updatedBy: 'seed',
};

export const exampleAudit: AuditEntry = {
  id: 1,
  at: '2026-12-20T10:00:00Z',
  user: 'admin@example.net',
  role: 'admin',
  action: 'update',
  resource: 'targets',
  resourceId: exampleTarget.id,
  before: { port: 3478 },
  after: { port: 5061 },
  reason: null,
};

export const exampleTargetsResource: ResourceDefinition = {
  name: 'targets',
  title: 'Targets',
  table: 'targets',
  primaryKey: 'id',
  idStrategy: 'uuid',
  fields: [
    { name: 'host', column: 'host', type: 'string', label: 'Hostname or IP', required: true, readOnly: false, listed: true, filterable: true },
    { name: 'regionId', column: 'region_id', type: 'reference', label: 'Region', required: true, readOnly: false, listed: true, filterable: true, references: 'regions' },
    { name: 'protocol', column: 'protocol', type: 'enum', label: 'Protocol', required: true, readOnly: false, listed: true, filterable: true, options: ['TCP', 'UDP', 'ICMP'], default: 'TCP' },
    { name: 'port', column: 'port', type: 'integer', label: 'Port', required: false, readOnly: false, listed: true, filterable: false, default: 3478 },
    { name: 'state', column: 'state', type: 'enum', label: 'State', required: true, readOnly: true, listed: true, filterable: true, options: ['learning', 'active', 'retired'] },
  ],
  deletePolicy: { kind: 'retire-if-referenced', stateField: 'state', retiredValue: 'retired', referencedBy: [{ table: 'samples', column: 'target_id' }] },
  sort: { field: 'host', direction: 'asc' },
  exportLimit: 10000,
  actions: ['test'],
};

export const exampleReportDraft: ReportDraft = {
  kind: 'report',
  version: 1,
  status: 'draft',
  approvedBy: null,
  approvedAt: null,
  regionId: exampleRegion.id,
  campaignId: exampleCampaign.id,
  windowEnd: exampleRegion.windowEnd,
  generatedAt: '2027-01-10T19:00:00Z',
  templateVersion: 'report-v1',
  complete: true,
  input: { regionId: exampleRegion.id },
  sections: {
    summary: 'The region moved to its new origin with no impact observed.',
    timeline: [{ at: '2027-01-09T17:03:00Z', text: 'Origin changed for 192.0.2.0/24.' }],
    impactBySource: [],
    openQuestions: [],
  },
  markdown: '# Post-window report\n\n## Summary\n\nThe region moved to its new origin with no impact observed.\n',
};
