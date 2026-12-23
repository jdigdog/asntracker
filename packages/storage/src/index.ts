import type { Repositories, SqlDatabase } from '@routemon/contracts';
import { D1CampaignRepository, D1RegionRepository, D1SourceRepository, D1TargetRepository } from './d1/config';
import { D1MeasurementRepository, D1PathRepository, D1SampleRepository } from './d1/data';
import { D1AsnSightingRepository, D1BgpStateRepository, D1BgpUpdateRepository, D1CoverageGapRepository, D1WatchedPrefixRepository } from './d1/bgp';
import {
  D1AuditLogRepository,
  D1BaselineRepository,
  D1EventRepository,
  D1IncidentRepository,
  D1LookupQuotaRepository,
  D1SeedRunRepository,
  D1SettingsRepository,
} from './d1/detection';
import { D1ResourceStore } from './d1/resources';

export interface StorageOptions {
  /** Id generator for rows with generated text ids. Defaults to crypto.randomUUID. */
  newId?: () => string;
}

/** D1 implementations of every repository interface. */
export function createRepositories(db: SqlDatabase, options: StorageOptions = {}): Repositories {
  const newId = options.newId ?? (() => crypto.randomUUID());
  return {
    campaigns: new D1CampaignRepository(db),
    regions: new D1RegionRepository(db),
    targets: new D1TargetRepository(db),
    sources: new D1SourceRepository(db),
    paths: new D1PathRepository(db),
    samples: new D1SampleRepository(db),
    measurements: new D1MeasurementRepository(db),
    bgpStates: new D1BgpStateRepository(db),
    bgpUpdates: new D1BgpUpdateRepository(db),
    watchedPrefixes: new D1WatchedPrefixRepository(db),
    coverageGaps: new D1CoverageGapRepository(db, newId),
    baselines: new D1BaselineRepository(db),
    events: new D1EventRepository(db),
    incidents: new D1IncidentRepository(db),
    settings: new D1SettingsRepository(db),
    auditLog: new D1AuditLogRepository(db),
    seedRuns: new D1SeedRunRepository(db),
    resources: new D1ResourceStore(db, newId),
    lookupQuotas: new D1LookupQuotaRepository(db),
    asnSightings: new D1AsnSightingRepository(db),
  };
}

export { createSettingsReader } from './settings-reader';
export { loadSeed, type SeedOptions, type SeedReport } from './seed';
export { MAX_UPDATE_BATCH } from './d1/bgp';
export { createRecordingDb, renderSeedSql, renderSql, type RecordingDatabase } from './recording';
