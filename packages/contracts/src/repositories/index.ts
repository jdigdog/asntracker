import type { Asn, Page, PageRequest, TimeRange } from '../common';
import type { ResourceDefinition } from '../admin/resource';
import type { AuditAction, AuditEntry, AuditEntryInput } from '../domain/audit';
import type { Baseline } from '../domain/baseline';
import type { AsnSighting, AsnSightingPoll, BgpState, BgpStateInput, BgpUpdate, BgpUpdateInput, CoverageFeed, CoverageGap, WatchedPrefix } from '../domain/bgp';
import type { Campaign } from '../domain/campaign';
import type { Event, EventType } from '../domain/event';
import type { Incident, IncidentStatus, IncidentSummary, NarrativeStatus } from '../domain/incident';
import type { Measurement } from '../domain/measurement';
import type { Hop, Path, PathInput } from '../domain/path';
import type { Region } from '../domain/region';
import type { Sample, SampleInput } from '../domain/sample';
import type { Setting, SettingKey, Settings } from '../domain/settings';
import type { ProbeIdentity, Source } from '../domain/source';
import type { Target, TargetState } from '../domain/target';
import type { Json } from '../common';

/**
 * One repository per table. Modules never write SQL; they use these interfaces, implemented
 * for D1 in @routemon/storage. All list methods are bounded by `limit` (capped at
 * MAX_PAGE_SIZE) and paginate with an opaque cursor.
 */

/** Result of an idempotent insert. */
export interface Inserted<K> {
  id: K;
  created: boolean;
}

export interface CampaignRepository {
  get(id: string): Promise<Campaign | null>;
  list(): Promise<Campaign[]>;
  /** Insert only; returns created=false when the id exists. */
  insertIfAbsent(campaign: Campaign): Promise<Inserted<string>>;
  upsert(campaign: Campaign): Promise<void>;
}

export interface RegionRepository {
  get(id: string): Promise<Region | null>;
  listByCampaign(campaignId: string): Promise<Region[]>;
  insertIfAbsent(region: Region): Promise<Inserted<string>>;
  upsert(region: Region): Promise<void>;
}

export interface TargetFilter {
  campaignId?: string;
  regionId?: string;
  state?: TargetState;
  enabled?: boolean;
}

export type TargetPatch = Partial<Omit<Target, 'id' | 'campaignId' | 'createdAt'>>;

export interface TargetRepository {
  get(id: string): Promise<Target | null>;
  list(filter: TargetFilter, page?: PageRequest): Promise<Page<Target>>;
  insertIfAbsent(target: Target): Promise<Inserted<string>>;
  update(id: string, patch: TargetPatch): Promise<Target | null>;
  setState(id: string, state: TargetState, at: string): Promise<void>;
  delete(id: string): Promise<boolean>;
  hasSamples(id: string): Promise<boolean>;
}

export interface SourceRepository {
  get(id: string): Promise<Source | null>;
  list(campaignId: string): Promise<Source[]>;
  insertIfAbsent(source: Source): Promise<Inserted<string>>;
  upsert(source: Source): Promise<void>;
  recordProbe(id: string, probe: ProbeIdentity, at: string): Promise<void>;
}

export interface PathRepository {
  get(id: number): Promise<Path | null>;
  getMany(ids: number[]): Promise<Path[]>;
  /** The path with this identity. A null asHash matches only rows with a null asHash. */
  find(ipHash: string, asHash: string | null): Promise<Path | null>;
  /**
   * De-duplicates on (ipHash, asHash). asHash is fixed at insert: when enrichment finds
   * different hop ASNs, insert the enriched path as a new row and re-point the sample.
   */
  insertIfAbsent(path: PathInput): Promise<Inserted<number>>;
  /** Records annotations that do not change identity (ASN names, hostnames) and marks the path enriched. */
  setEnrichment(id: number, hops: Hop[], at: string): Promise<void>;
  listUnenriched(limit: number): Promise<Path[]>;
}

export interface SampleRepository {
  get(id: number): Promise<Sample | null>;
  /** De-duplicates on (measurementId, sourceId, targetId). */
  insertIfAbsent(sample: SampleInput): Promise<Inserted<number>>;
  listForPair(sourceId: string, targetId: string, range: TimeRange, page?: PageRequest): Promise<Page<Sample>>;
  listForRegion(regionId: string, range: TimeRange, page?: PageRequest): Promise<Page<Sample>>;
  /** Latest sample per source-target pair at or before `at`, within the lookback. */
  latestPerPair(campaignId: string, at: string, lookbackMinutes: number): Promise<Sample[]>;
  previousForPair(sourceId: string, targetId: string, before: string): Promise<Sample | null>;
  /** Re-point a sample at another path row (used after enrichment). */
  setPath(sampleId: number, pathId: number): Promise<void>;
}

export interface MeasurementRepository {
  get(id: string): Promise<Measurement | null>;
  create(measurement: Measurement): Promise<void>;
  listDue(now: string, limit: number): Promise<Measurement[]>;
  listByRequest(requestId: string): Promise<Measurement[]>;
  markFetched(id: string, at: string): Promise<void>;
  /** Schedule another fetch attempt, or mark failed when nextFetchAt is null. */
  reschedule(id: string, nextFetchAt: string | null, error: string | null): Promise<void>;
}

export interface BgpStateRepository {
  get(id: number): Promise<BgpState | null>;
  insert(state: BgpStateInput): Promise<number>;
  latest(prefix: string, before?: string): Promise<BgpState | null>;
  listForPrefix(prefix: string, range: TimeRange, page?: PageRequest): Promise<Page<BgpState>>;
  listForRegion(regionId: string, range: TimeRange, page?: PageRequest): Promise<Page<BgpState>>;
}

export interface UpdateBucket {
  /** Bucket start. */
  at: string;
  announcements: number;
  withdrawals: number;
}

export interface BgpUpdateRepository {
  getMany(ids: number[]): Promise<BgpUpdate[]>;
  /** De-duplicates on messageKey; returns ids of newly inserted rows only. */
  insertBatch(updates: BgpUpdateInput[]): Promise<number[]>;
  listForPrefix(prefix: string, range: TimeRange, page?: PageRequest): Promise<Page<BgpUpdate>>;
  bucketsForRegion(regionId: string, range: TimeRange, bucketMinutes: number): Promise<UpdateBucket[]>;
  /** AS_PATHs seen for a prefix in a range, with counts (for the Sankey view). */
  asPathsForPrefix(prefix: string, range: TimeRange, limit: number): Promise<{ asPath: Asn[]; count: number }[]>;
}

/** Campaign ASN sightings per prefix (contracts 1.9.0). Small: one row per (asn, prefix). */
export interface AsnSightingRepository {
  /**
   * Records one stored poll: upserts a row per ASN seen (setting lastSeenAt, origin fields and
   * clearing goneAt) and sets goneAt on this prefix's other rows that are not yet gone.
   * One batch, at most two statements plus one per ASN seen.
   */
  recordPoll(poll: AsnSightingPoll): Promise<void>;
  /** Every sighting of the given ASNs, newest lastSeenAt first, at most `limit` rows. */
  list(asns: Asn[], limit: number): Promise<AsnSighting[]>;
}

export interface WatchedPrefixRepository {
  list(campaignId: string, options?: { activeOnly?: boolean }): Promise<WatchedPrefix[]>;
  upsert(prefix: WatchedPrefix): Promise<void>;
  assignRegion(campaignId: string, prefix: string, regionId: string | null): Promise<void>;
  deactivateMissing(campaignId: string, parentRange: string, seen: string[], at: string): Promise<number>;
}

export interface CoverageGapRepository {
  open(feed: CoverageFeed, startedAt: string, reason: string): Promise<CoverageGap>;
  close(id: string, endedAt: string): Promise<void>;
  /** Gaps overlapping the range. */
  listForRange(range: TimeRange, feed?: CoverageFeed): Promise<CoverageGap[]>;
  openGap(feed: CoverageFeed): Promise<CoverageGap | null>;
}

export interface BaselineRepository {
  get(sourceId: string, targetId: string, epoch: number): Promise<Baseline | null>;
  upsert(baseline: Baseline): Promise<void>;
  /** Freeze all baselines of the given targets. */
  freeze(targetIds: string[]): Promise<number>;
}

export interface EventFilter {
  regionId?: string;
  incidentId?: string;
  types?: EventType[];
  range?: TimeRange;
}

export interface EventRepository {
  get(id: string): Promise<Event | null>;
  /** Idempotent on the deterministic id. */
  insertIfAbsent(event: Event): Promise<Inserted<string>>;
  list(filter: EventFilter, page?: PageRequest): Promise<Page<Event>>;
  assignIncident(eventIds: string[], incidentId: string): Promise<void>;
}

export interface IncidentFilter {
  campaignId?: string;
  regionId?: string;
  status?: IncidentStatus;
  range?: TimeRange;
}

export interface NarrativeUpdate {
  narrative: string | null;
  narrativeStatus: NarrativeStatus;
  narrativeInput: IncidentSummary | null;
  narrativeModel: string | null;
  promptVersion: string | null;
}

export interface IncidentRepository {
  get(id: string): Promise<Incident | null>;
  /** Idempotent on id. */
  open(incident: Pick<Incident, 'id' | 'campaignId' | 'regionId' | 'openedAt' | 'anchorEventId'>): Promise<Inserted<string>>;
  findOpen(regionId: string): Promise<Incident | null>;
  listOpen(campaignId: string): Promise<Incident[]>;
  setAnchor(id: string, anchorEventId: string): Promise<void>;
  close(id: string, closedAt: string, summary: IncidentSummary): Promise<void>;
  setNarrative(id: string, update: NarrativeUpdate): Promise<void>;
  list(filter: IncidentFilter, page?: PageRequest): Promise<Page<Incident>>;
}

export interface SettingsRepository {
  get(key: string): Promise<Setting | null>;
  getAll(): Promise<Setting[]>;
  /** Insert only; existing values are left alone. */
  insertIfAbsent(key: string, value: Json, by: string, at: string): Promise<Inserted<string>>;
  set(key: string, value: Json, by: string, at: string): Promise<Setting>;
}

/** Typed, validated view of settings used by modules. */
export interface SettingsReader {
  get<K extends SettingKey>(key: K): Promise<Settings[K]>;
  /** All known settings, validated. Throws when a required key is missing or invalid. */
  all(): Promise<Settings>;
}

export interface SeedRun {
  campaignId: string;
  appliedAt: string;
  mode: 'fill' | 'force';
}

/** Per-campaign marker recording that the seed has been applied once. */
export interface SeedRunRepository {
  get(campaignId: string): Promise<SeedRun | null>;
  /** Insert only; the first run is kept. */
  record(run: SeedRun): Promise<void>;
}

/**
 * Shared, fixed-window counters for calls to rate-limited outside APIs, held in D1 so every
 * isolate sees the same count (contracts 1.8.0). A window is named by its start time; the
 * caller aligns it (for example to 5-minute boundaries).
 */
export interface LookupQuotaRepository {
  /**
   * Atomically takes up to `want` units from the window `windowStart` of `key`, never past
   * `cap` in that window, and returns how many were granted (0 when the window is spent).
   * Rows of `key` for windows that started before `pruneBefore` may be deleted.
   */
  take(key: string, windowStart: string, want: number, cap: number, pruneBefore: string): Promise<number>;
}

export interface AuditFilter {
  user?: string;
  resource?: string;
  action?: AuditAction;
  range?: TimeRange;
}

export interface AuditLogRepository {
  append(entry: AuditEntryInput): Promise<number>;
  list(filter: AuditFilter, page?: PageRequest): Promise<Page<AuditEntry>>;
}

export type ResourceRow = Record<string, Json>;

/**
 * Generic CRUD over an admin resource table, driven by its ResourceDefinition. Column names
 * come only from the definition, never from request input.
 */
export interface ResourceStore {
  list(def: ResourceDefinition, filter: Record<string, Json>, page?: PageRequest): Promise<Page<ResourceRow>>;
  get(def: ResourceDefinition, id: string): Promise<ResourceRow | null>;
  create(def: ResourceDefinition, row: ResourceRow): Promise<ResourceRow>;
  update(def: ResourceDefinition, id: string, patch: ResourceRow): Promise<ResourceRow | null>;
  /** Applies the definition's delete policy. */
  remove(def: ResourceDefinition, id: string, at: string): Promise<'deleted' | 'retired' | 'not_found'>;
  /** Every row, for config export. Bounded by the definition's exportLimit. */
  exportAll(def: ResourceDefinition): Promise<ResourceRow[]>;
}

export interface Repositories {
  campaigns: CampaignRepository;
  regions: RegionRepository;
  targets: TargetRepository;
  sources: SourceRepository;
  paths: PathRepository;
  samples: SampleRepository;
  measurements: MeasurementRepository;
  bgpStates: BgpStateRepository;
  bgpUpdates: BgpUpdateRepository;
  watchedPrefixes: WatchedPrefixRepository;
  coverageGaps: CoverageGapRepository;
  baselines: BaselineRepository;
  events: EventRepository;
  incidents: IncidentRepository;
  settings: SettingsRepository;
  auditLog: AuditLogRepository;
  seedRuns: SeedRunRepository;
  resources: ResourceStore;
  lookupQuotas: LookupQuotaRepository;
  asnSightings: AsnSightingRepository;
}
