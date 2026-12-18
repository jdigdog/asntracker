import type {
  Campaign,
  CampaignRepository,
  Inserted,
  Page,
  PageRequest,
  ProbeIdentity,
  Region,
  RegionRepository,
  Source,
  SourceRepository,
  SqlDatabase,
  Target,
  TargetFilter,
  TargetPatch,
  TargetRepository,
  TargetState,
} from '@routemon/contracts';
import {
  type Row,
  bit,
  clampLimit,
  cond,
  fromJson,
  fromJsonNullable,
  keysetClause,
  num,
  numNullable,
  str,
  strNullable,
  toBool,
  toJson,
  toPage,
  where,
} from './util';

/* ---------- campaigns ---------- */

const campaignRow = (r: Row): Campaign => ({
  id: str(r.id),
  name: str(r.name),
  publishedRanges: fromJson(r.published_ranges),
  excludedSourceAsns: fromJson(r.excluded_source_asns),
  defaultProbe: fromJson(r.default_probe),
  notes: fromJson(r.notes),
  createdAt: str(r.created_at),
});

const campaignParams = (c: Campaign) => [
  c.id,
  c.name,
  toJson(c.publishedRanges),
  toJson(c.excludedSourceAsns),
  toJson(c.defaultProbe),
  toJson(c.notes),
  c.createdAt,
];

export class D1CampaignRepository implements CampaignRepository {
  constructor(private readonly db: SqlDatabase) {}

  async get(id: string) {
    const r = await this.db.prepare('SELECT * FROM campaigns WHERE id = ?').bind(id).first<Row>();
    return r ? campaignRow(r) : null;
  }

  async list() {
    const { results } = await this.db.prepare('SELECT * FROM campaigns ORDER BY created_at, id LIMIT 1000').all<Row>();
    return results.map(campaignRow);
  }

  async insertIfAbsent(c: Campaign): Promise<Inserted<string>> {
    const res = await this.db
      .prepare(
        `INSERT INTO campaigns (id, name, published_ranges, excluded_source_asns, default_probe, notes, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
      )
      .bind(...campaignParams(c))
      .run();
    return { id: c.id, created: (res.meta.changes ?? 0) > 0 };
  }

  async upsert(c: Campaign) {
    await this.db
      .prepare(
        `INSERT INTO campaigns (id, name, published_ranges, excluded_source_asns, default_probe, notes, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET name = excluded.name, published_ranges = excluded.published_ranges,
           excluded_source_asns = excluded.excluded_source_asns, default_probe = excluded.default_probe, notes = excluded.notes`,
      )
      .bind(...campaignParams(c))
      .run();
  }
}

/* ---------- regions ---------- */

const regionRow = (r: Row): Region => ({
  id: str(r.id),
  campaignId: str(r.campaign_id),
  name: str(r.name),
  awsRegion: str(r.aws_region),
  asn: num(r.asn),
  windowStart: str(r.window_start),
  windowEnd: str(r.window_end),
  enabled: toBool(r.enabled),
});

const regionParams = (r: Region) => [r.id, r.campaignId, r.name, r.awsRegion, r.asn, r.windowStart, r.windowEnd, bit(r.enabled)];
const REGION_INSERT = `INSERT INTO regions (id, campaign_id, name, aws_region, asn, window_start, window_end, enabled) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`;

export class D1RegionRepository implements RegionRepository {
  constructor(private readonly db: SqlDatabase) {}

  async get(id: string) {
    const r = await this.db.prepare('SELECT * FROM regions WHERE id = ?').bind(id).first<Row>();
    return r ? regionRow(r) : null;
  }

  async listByCampaign(campaignId: string) {
    const { results } = await this.db
      .prepare('SELECT * FROM regions WHERE campaign_id = ? ORDER BY window_start, id LIMIT 1000')
      .bind(campaignId)
      .all<Row>();
    return results.map(regionRow);
  }

  async insertIfAbsent(r: Region): Promise<Inserted<string>> {
    const res = await this.db.prepare(`${REGION_INSERT} ON CONFLICT (id) DO NOTHING`).bind(...regionParams(r)).run();
    return { id: r.id, created: (res.meta.changes ?? 0) > 0 };
  }

  async upsert(r: Region) {
    await this.db
      .prepare(
        `${REGION_INSERT} ON CONFLICT (id) DO UPDATE SET name = excluded.name, aws_region = excluded.aws_region,
         asn = excluded.asn, window_start = excluded.window_start, window_end = excluded.window_end, enabled = excluded.enabled`,
      )
      .bind(...regionParams(r))
      .run();
  }
}

/* ---------- targets ---------- */

export const TARGET_COLUMNS: Record<keyof Target, string> = {
  id: 'id',
  campaignId: 'campaign_id',
  regionId: 'region_id',
  host: 'host',
  probeType: 'probe_type',
  protocol: 'protocol',
  port: 'port',
  enabled: 'enabled',
  state: 'state',
  label: 'label',
  notes: 'notes',
  overrideReason: 'override_reason',
  baselineEpoch: 'baseline_epoch',
  stateChangedAt: 'state_changed_at',
  createdAt: 'created_at',
  updatedAt: 'updated_at',
};

const targetRow = (r: Row): Target => ({
  id: str(r.id),
  campaignId: str(r.campaign_id),
  regionId: str(r.region_id),
  host: str(r.host),
  probeType: str(r.probe_type) as Target['probeType'],
  protocol: str(r.protocol) as Target['protocol'],
  port: numNullable(r.port),
  enabled: toBool(r.enabled),
  state: str(r.state) as TargetState,
  label: strNullable(r.label),
  notes: strNullable(r.notes),
  overrideReason: strNullable(r.override_reason),
  baselineEpoch: num(r.baseline_epoch),
  stateChangedAt: str(r.state_changed_at),
  createdAt: str(r.created_at),
  updatedAt: str(r.updated_at),
});

const targetValue = (key: keyof Target, v: unknown) => (key === 'enabled' ? bit(Boolean(v)) : v);

export class D1TargetRepository implements TargetRepository {
  constructor(private readonly db: SqlDatabase) {}

  async get(id: string) {
    const r = await this.db.prepare('SELECT * FROM targets WHERE id = ?').bind(id).first<Row>();
    return r ? targetRow(r) : null;
  }

  async list(filter: TargetFilter, page?: PageRequest): Promise<Page<Target>> {
    const limit = clampLimit(page?.limit);
    const w = where([
      filter.campaignId !== undefined ? cond('campaign_id = ?', filter.campaignId) : cond(''),
      filter.regionId !== undefined ? cond('region_id = ?', filter.regionId) : cond(''),
      filter.state !== undefined ? cond('state = ?', filter.state) : cond(''),
      filter.enabled !== undefined ? cond('enabled = ?', bit(filter.enabled)) : cond(''),
      keysetClause(page, 'host', 'id', 'asc'),
    ]);
    const { results } = await this.db
      .prepare(`SELECT * FROM targets ${w.sql} ORDER BY host, id LIMIT ?`)
      .bind(...w.params, limit + 1)
      .all<Row>();
    return toPage(results.map(targetRow), limit, (t) => ({ k: t.host, id: t.id }));
  }

  async insertIfAbsent(t: Target): Promise<Inserted<string>> {
    const keys = Object.keys(TARGET_COLUMNS) as (keyof Target)[];
    const res = await this.db
      .prepare(
        `INSERT INTO targets (${keys.map((k) => TARGET_COLUMNS[k]).join(', ')}) VALUES (${keys.map(() => '?').join(', ')})
         ON CONFLICT DO NOTHING`,
      )
      .bind(...keys.map((k) => targetValue(k, t[k])))
      .run();
    return { id: t.id, created: (res.meta.changes ?? 0) > 0 };
  }

  async update(id: string, patch: TargetPatch) {
    const keys = (Object.keys(patch) as (keyof TargetPatch)[]).filter(
      (k) => k in TARGET_COLUMNS && patch[k] !== undefined,
    );
    if (keys.length > 0) {
      await this.db
        .prepare(`UPDATE targets SET ${keys.map((k) => `${TARGET_COLUMNS[k]} = ?`).join(', ')} WHERE id = ?`)
        .bind(...keys.map((k) => targetValue(k, patch[k])), id)
        .run();
    }
    return this.get(id);
  }

  async setState(id: string, state: TargetState, at: string) {
    await this.db
      .prepare('UPDATE targets SET state = ?, state_changed_at = ?, updated_at = ? WHERE id = ? AND state <> ?')
      .bind(state, at, at, id, state)
      .run();
  }

  async delete(id: string) {
    const res = await this.db.prepare('DELETE FROM targets WHERE id = ?').bind(id).run();
    return (res.meta.changes ?? 0) > 0;
  }

  async hasSamples(id: string) {
    const r = await this.db.prepare('SELECT 1 AS x FROM samples WHERE target_id = ? LIMIT 1').bind(id).first<Row>();
    return r !== null;
  }
}

/* ---------- sources ---------- */

const sourceRow = (r: Row): Source => ({
  id: str(r.id),
  campaignId: str(r.campaign_id),
  metro: str(r.metro),
  country: strNullable(r.country),
  asn: numNullable(r.asn),
  networkName: strNullable(r.network_name),
  type: strNullable(r.type) as Source['type'],
  fallbackFor: strNullable(r.fallback_for),
  rank: num(r.rank),
  regionId: strNullable(r.region_id),
  enabled: toBool(r.enabled),
  lastProbe: fromJsonNullable(r.last_probe),
});

const sourceParams = (s: Source) => [
  s.id,
  s.campaignId,
  s.metro,
  s.country,
  s.asn,
  s.networkName,
  s.type,
  s.fallbackFor,
  s.rank,
  s.regionId,
  bit(s.enabled),
  s.lastProbe === null ? null : toJson(s.lastProbe),
];
const SOURCE_INSERT = `INSERT INTO sources (id, campaign_id, metro, country, asn, network_name, type, fallback_for, rank, region_id, enabled, last_probe)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

export class D1SourceRepository implements SourceRepository {
  constructor(private readonly db: SqlDatabase) {}

  async get(id: string) {
    const r = await this.db.prepare('SELECT * FROM sources WHERE id = ?').bind(id).first<Row>();
    return r ? sourceRow(r) : null;
  }

  async list(campaignId: string) {
    const { results } = await this.db
      .prepare(
        `SELECT * FROM sources WHERE campaign_id = ?
         ORDER BY COALESCE(fallback_for, id), fallback_for IS NOT NULL, rank, id LIMIT 2000`,
      )
      .bind(campaignId)
      .all<Row>();
    return results.map(sourceRow);
  }

  async insertIfAbsent(s: Source): Promise<Inserted<string>> {
    const res = await this.db.prepare(`${SOURCE_INSERT} ON CONFLICT (id) DO NOTHING`).bind(...sourceParams(s)).run();
    return { id: s.id, created: (res.meta.changes ?? 0) > 0 };
  }

  async upsert(s: Source) {
    await this.db
      .prepare(
        `${SOURCE_INSERT} ON CONFLICT (id) DO UPDATE SET metro = excluded.metro, country = excluded.country, asn = excluded.asn,
         network_name = excluded.network_name, type = excluded.type, fallback_for = excluded.fallback_for, rank = excluded.rank,
         region_id = excluded.region_id, enabled = excluded.enabled, last_probe = excluded.last_probe`,
      )
      .bind(...sourceParams(s))
      .run();
  }

  async recordProbe(id: string, probe: ProbeIdentity, at: string) {
    await this.db.prepare('UPDATE sources SET last_probe = ? WHERE id = ?').bind(toJson({ ...probe, at }), id).run();
  }
}
