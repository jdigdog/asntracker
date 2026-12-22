import type {
  AuditEntry,
  AuditEntryInput,
  AuditFilter,
  AuditLogRepository,
  Baseline,
  BaselineRepository,
  Event,
  EventFilter,
  EventRepository,
  Incident,
  IncidentFilter,
  IncidentRepository,
  IncidentSummary,
  LookupQuotaRepository,
  Inserted,
  Json,
  NarrativeUpdate,
  Page,
  PageRequest,
  SeedRun,
  SeedRunRepository,
  Setting,
  SettingsRepository,
  SqlDatabase,
} from '@routemon/contracts';
import {
  type Row,
  bit,
  chunks,
  clampLimit,
  cond,
  fromJson,
  fromJsonNullable,
  keysetClause,
  num,
  numNullable,
  placeholders,
  str,
  strNullable,
  toBool,
  toJson,
  toPage,
  where,
} from './util';

/* ---------- baselines ---------- */

const baselineRow = (r: Row): Baseline => ({
  sourceId: str(r.source_id),
  targetId: str(r.target_id),
  epoch: num(r.epoch),
  computedAt: str(r.computed_at),
  frozen: toBool(r.frozen),
  asHashes: fromJson(r.as_hashes),
  pathBasis: r.path_basis === 'enriched' ? 'enriched' : 'probe',
  lossPct: { p50: numNullable(r.loss_p50), p95: numNullable(r.loss_p95) },
  rttMs: { p50: numNullable(r.rtt_p50), p95: numNullable(r.rtt_p95) },
  sampleCount: num(r.sample_count),
});

export class D1BaselineRepository implements BaselineRepository {
  constructor(private readonly db: SqlDatabase) {}

  async get(sourceId: string, targetId: string, epoch: number) {
    const r = await this.db
      .prepare('SELECT * FROM baselines WHERE source_id = ? AND target_id = ? AND epoch = ?')
      .bind(sourceId, targetId, epoch)
      .first<Row>();
    return r ? baselineRow(r) : null;
  }

  /** Frozen baselines are never overwritten. */
  async upsert(b: Baseline) {
    await this.db
      .prepare(
        `INSERT INTO baselines (source_id, target_id, epoch, computed_at, frozen, as_hashes, path_basis, loss_p50, loss_p95, rtt_p50, rtt_p95, sample_count)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (source_id, target_id, epoch) DO UPDATE SET computed_at = excluded.computed_at, frozen = excluded.frozen,
           as_hashes = excluded.as_hashes, path_basis = excluded.path_basis, loss_p50 = excluded.loss_p50, loss_p95 = excluded.loss_p95, rtt_p50 = excluded.rtt_p50,
           rtt_p95 = excluded.rtt_p95, sample_count = excluded.sample_count
         WHERE baselines.frozen = 0`,
      )
      .bind(b.sourceId, b.targetId, b.epoch, b.computedAt, bit(b.frozen), toJson(b.asHashes), b.pathBasis, b.lossPct.p50, b.lossPct.p95, b.rttMs.p50, b.rttMs.p95, b.sampleCount)
      .run();
  }

  async freeze(targetIds: string[]) {
    let n = 0;
    for (const part of chunks(targetIds)) {
      const res = await this.db
        .prepare(`UPDATE baselines SET frozen = 1 WHERE frozen = 0 AND target_id IN ${placeholders(part.length)}`)
        .bind(...part)
        .run();
      n += res.meta.changes ?? 0;
    }
    return n;
  }
}

/* ---------- events ---------- */

const eventRow = (r: Row): Event => ({
  id: str(r.id),
  campaignId: str(r.campaign_id),
  type: str(r.type) as Event['type'],
  severity: str(r.severity) as Event['severity'],
  regionId: strNullable(r.region_id),
  sourceId: strNullable(r.source_id),
  targetId: strNullable(r.target_id),
  prefix: strNullable(r.prefix),
  occurredAt: str(r.occurred_at),
  detectedAt: str(r.detected_at),
  before: fromJsonNullable(r.before_ref),
  after: fromJsonNullable(r.after_ref),
  detail: fromJson(r.detail),
  incidentId: strNullable(r.incident_id),
  ruleVersion: num(r.rule_version),
});

export class D1EventRepository implements EventRepository {
  constructor(private readonly db: SqlDatabase) {}

  async get(id: string) {
    const r = await this.db.prepare('SELECT * FROM events WHERE id = ?').bind(id).first<Row>();
    return r ? eventRow(r) : null;
  }

  async insertIfAbsent(e: Event): Promise<Inserted<string>> {
    const res = await this.db
      .prepare(
        `INSERT INTO events (id, campaign_id, type, severity, region_id, source_id, target_id, prefix, occurred_at, detected_at,
           before_ref, after_ref, detail, incident_id, rule_version)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
      )
      .bind(
        e.id,
        e.campaignId,
        e.type,
        e.severity,
        e.regionId,
        e.sourceId,
        e.targetId,
        e.prefix,
        e.occurredAt,
        e.detectedAt,
        e.before === null ? null : toJson(e.before),
        e.after === null ? null : toJson(e.after),
        toJson(e.detail),
        e.incidentId,
        e.ruleVersion,
      )
      .run();
    return { id: e.id, created: (res.meta.changes ?? 0) > 0 };
  }

  async list(filter: EventFilter, page?: PageRequest): Promise<Page<Event>> {
    const limit = clampLimit(page?.limit);
    if (filter.types && filter.types.length === 0) return { items: [], nextCursor: null };
    const w = where([
      filter.regionId !== undefined ? cond('region_id = ?', filter.regionId) : cond(''),
      filter.incidentId !== undefined ? cond('incident_id = ?', filter.incidentId) : cond(''),
      filter.types ? cond(`type IN ${placeholders(filter.types.length)}`, ...filter.types) : cond(''),
      filter.range ? cond('occurred_at >= ? AND occurred_at <= ?', filter.range.from, filter.range.to) : cond(''),
      keysetClause(page, 'occurred_at', 'id', 'asc'),
    ]);
    const { results } = await this.db
      .prepare(`SELECT * FROM events ${w.sql} ORDER BY occurred_at, id LIMIT ?`)
      .bind(...w.params, limit + 1)
      .all<Row>();
    return toPage(results.map(eventRow), limit, (e) => ({ k: e.occurredAt, id: e.id }));
  }

  async assignIncident(eventIds: string[], incidentId: string) {
    for (const part of chunks(eventIds)) {
      await this.db
        .prepare(`UPDATE events SET incident_id = ? WHERE id IN ${placeholders(part.length)}`)
        .bind(incidentId, ...part)
        .run();
    }
  }
}

/* ---------- incidents ---------- */

const incidentRow = (r: Row): Incident => ({
  id: str(r.id),
  campaignId: str(r.campaign_id),
  regionId: str(r.region_id),
  status: str(r.status) as Incident['status'],
  openedAt: str(r.opened_at),
  closedAt: strNullable(r.closed_at),
  anchorEventId: strNullable(r.anchor_event_id),
  summary: fromJsonNullable<IncidentSummary>(r.summary),
  narrative: strNullable(r.narrative),
  narrativeStatus: str(r.narrative_status) as Incident['narrativeStatus'],
  narrativeInput: fromJsonNullable<IncidentSummary>(r.narrative_input),
  narrativeModel: strNullable(r.narrative_model),
  promptVersion: strNullable(r.prompt_version),
});

export class D1IncidentRepository implements IncidentRepository {
  constructor(private readonly db: SqlDatabase) {}

  async get(id: string) {
    const r = await this.db.prepare('SELECT * FROM incidents WHERE id = ?').bind(id).first<Row>();
    return r ? incidentRow(r) : null;
  }

  async open(i: Pick<Incident, 'id' | 'campaignId' | 'regionId' | 'openedAt' | 'anchorEventId'>): Promise<Inserted<string>> {
    const res = await this.db
      .prepare(
        `INSERT INTO incidents (id, campaign_id, region_id, status, opened_at, anchor_event_id) VALUES (?, ?, ?, 'open', ?, ?)
         ON CONFLICT (id) DO NOTHING`,
      )
      .bind(i.id, i.campaignId, i.regionId, i.openedAt, i.anchorEventId)
      .run();
    return { id: i.id, created: (res.meta.changes ?? 0) > 0 };
  }

  async findOpen(regionId: string) {
    const r = await this.db
      .prepare(`SELECT * FROM incidents WHERE region_id = ? AND status = 'open' ORDER BY opened_at DESC LIMIT 1`)
      .bind(regionId)
      .first<Row>();
    return r ? incidentRow(r) : null;
  }

  async listOpen(campaignId: string) {
    const { results } = await this.db
      .prepare(`SELECT * FROM incidents WHERE campaign_id = ? AND status = 'open' ORDER BY opened_at LIMIT 1000`)
      .bind(campaignId)
      .all<Row>();
    return results.map(incidentRow);
  }

  async setAnchor(id: string, anchorEventId: string) {
    await this.db.prepare('UPDATE incidents SET anchor_event_id = ? WHERE id = ?').bind(anchorEventId, id).run();
  }

  async close(id: string, closedAt: string, summary: IncidentSummary) {
    await this.db
      .prepare(`UPDATE incidents SET status = 'closed', closed_at = ?, summary = ? WHERE id = ?`)
      .bind(closedAt, toJson(summary), id)
      .run();
  }

  async setNarrative(id: string, u: NarrativeUpdate) {
    await this.db
      .prepare('UPDATE incidents SET narrative = ?, narrative_status = ?, narrative_input = ?, narrative_model = ?, prompt_version = ? WHERE id = ?')
      .bind(u.narrative, u.narrativeStatus, u.narrativeInput === null ? null : toJson(u.narrativeInput), u.narrativeModel, u.promptVersion, id)
      .run();
  }

  async list(filter: IncidentFilter, page?: PageRequest): Promise<Page<Incident>> {
    const limit = clampLimit(page?.limit);
    const w = where([
      filter.campaignId !== undefined ? cond('campaign_id = ?', filter.campaignId) : cond(''),
      filter.regionId !== undefined ? cond('region_id = ?', filter.regionId) : cond(''),
      filter.status !== undefined ? cond('status = ?', filter.status) : cond(''),
      filter.range ? cond('opened_at >= ? AND opened_at <= ?', filter.range.from, filter.range.to) : cond(''),
      keysetClause(page, 'opened_at', 'id', 'desc'),
    ]);
    const { results } = await this.db
      .prepare(`SELECT * FROM incidents ${w.sql} ORDER BY opened_at DESC, id DESC LIMIT ?`)
      .bind(...w.params, limit + 1)
      .all<Row>();
    return toPage(results.map(incidentRow), limit, (i) => ({ k: i.openedAt, id: i.id }));
  }
}

/* ---------- settings ---------- */

const settingRow = (r: Row): Setting => ({
  key: str(r.key),
  value: fromJson<Json>(r.value),
  updatedAt: str(r.updated_at),
  updatedBy: str(r.updated_by),
});

export class D1SettingsRepository implements SettingsRepository {
  constructor(private readonly db: SqlDatabase) {}

  async get(key: string) {
    const r = await this.db.prepare('SELECT * FROM settings WHERE key = ?').bind(key).first<Row>();
    return r ? settingRow(r) : null;
  }

  async getAll() {
    const { results } = await this.db.prepare('SELECT * FROM settings ORDER BY key LIMIT 1000').all<Row>();
    return results.map(settingRow);
  }

  async insertIfAbsent(key: string, value: Json, by: string, at: string): Promise<Inserted<string>> {
    const res = await this.db
      .prepare('INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?) ON CONFLICT (key) DO NOTHING')
      .bind(key, toJson(value), at, by)
      .run();
    return { id: key, created: (res.meta.changes ?? 0) > 0 };
  }

  async set(key: string, value: Json, by: string, at: string) {
    await this.db
      .prepare(
        `INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
      )
      .bind(key, toJson(value), at, by)
      .run();
    return { key, value, updatedAt: at, updatedBy: by };
  }
}

/* ---------- audit_log ---------- */

const auditRow = (r: Row): AuditEntry => ({
  id: num(r.id),
  at: str(r.at),
  user: str(r.user),
  role: str(r.role) as AuditEntry['role'],
  action: str(r.action) as AuditEntry['action'],
  resource: str(r.resource),
  resourceId: strNullable(r.resource_id),
  before: fromJsonNullable<Json>(r.before),
  after: fromJsonNullable<Json>(r.after),
  reason: strNullable(r.reason),
});

export class D1AuditLogRepository implements AuditLogRepository {
  constructor(private readonly db: SqlDatabase) {}

  async append(e: AuditEntryInput) {
    const res = await this.db
      .prepare('INSERT INTO audit_log (at, user, role, action, resource, resource_id, before, after, reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(e.at, e.user, e.role, e.action, e.resource, e.resourceId, e.before === null ? null : toJson(e.before), e.after === null ? null : toJson(e.after), e.reason)
      .run();
    return num(res.meta.last_row_id);
  }

  async list(filter: AuditFilter, page?: PageRequest): Promise<Page<AuditEntry>> {
    const limit = clampLimit(page?.limit);
    const w = where([
      filter.user !== undefined ? cond('user = ?', filter.user) : cond(''),
      filter.resource !== undefined ? cond('resource = ?', filter.resource) : cond(''),
      filter.action !== undefined ? cond('action = ?', filter.action) : cond(''),
      filter.range ? cond('at >= ? AND at <= ?', filter.range.from, filter.range.to) : cond(''),
      keysetClause(page, 'at', 'id', 'desc'),
    ]);
    const { results } = await this.db
      .prepare(`SELECT * FROM audit_log ${w.sql} ORDER BY at DESC, id DESC LIMIT ?`)
      .bind(...w.params, limit + 1)
      .all<Row>();
    return toPage(results.map(auditRow), limit, (a) => ({ k: a.at, id: a.id }));
  }
}

/* ---------- seed_runs ---------- */

export class D1SeedRunRepository implements SeedRunRepository {
  constructor(private readonly db: SqlDatabase) {}

  async get(campaignId: string): Promise<SeedRun | null> {
    const r = await this.db.prepare('SELECT * FROM seed_runs WHERE campaign_id = ?').bind(campaignId).first<Row>();
    return r ? { campaignId: str(r.campaign_id), appliedAt: str(r.applied_at), mode: str(r.mode) as SeedRun['mode'] } : null;
  }

  async record(run: SeedRun) {
    await this.db
      .prepare('INSERT INTO seed_runs (campaign_id, applied_at, mode) VALUES (?, ?, ?) ON CONFLICT (campaign_id) DO NOTHING')
      .bind(run.campaignId, run.appliedAt, run.mode)
      .run();
  }
}

/* ---------- lookup_quota ---------- */

export class D1LookupQuotaRepository implements LookupQuotaRepository {
  constructor(private readonly db: SqlDatabase) {}

  async take(key: string, windowStart: string, want: number, cap: number, pruneBefore: string): Promise<number> {
    const w = Math.max(0, Math.floor(want));
    const c = Math.max(0, Math.floor(cap));
    if (w === 0) return 0;
    // One upsert: SET expressions read the row as it was, so last_grant and spent agree.
    const [, taken] = await this.db.batch<Row>([
      this.db.prepare('DELETE FROM lookup_quota WHERE key = ? AND window_start < ?').bind(key, pruneBefore),
      this.db
        .prepare(
          `INSERT INTO lookup_quota (key, window_start, spent, last_grant) VALUES (?, ?, MIN(?, ?), MIN(?, ?))
           ON CONFLICT (key, window_start) DO UPDATE SET
             last_grant = MIN(?, MAX(0, ? - spent)),
             spent = spent + MIN(?, MAX(0, ? - spent))
           RETURNING last_grant`,
        )
        .bind(key, windowStart, w, c, w, c, w, c, w, c),
    ]);
    const granted = Number(taken?.results[0]?.last_grant ?? 0);
    return Number.isFinite(granted) ? granted : 0;
  }
}
