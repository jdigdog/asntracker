import type {
  Hop,
  Inserted,
  Measurement,
  MeasurementRepository,
  Page,
  PageRequest,
  Path,
  PathInput,
  PathRepository,
  Sample,
  SampleInput,
  SampleRepository,
  SqlDatabase,
  TimeRange,
} from '@routemon/contracts';
import {
  type Row,
  bitNullable,
  chunks,
  clampLimit,
  cond,
  fromJson,
  keysetClause,
  num,
  numNullable,
  placeholders,
  str,
  strNullable,
  toBoolNullable,
  toJson,
  toPage,
  where,
} from './util';

/* ---------- paths ---------- */

const pathRow = (r: Row): Path => ({
  id: num(r.id),
  ipHash: str(r.ip_hash),
  asHash: strNullable(r.as_hash),
  hops: fromJson<Hop[]>(r.hops),
  hopCount: num(r.hop_count),
  firstSeenAt: str(r.first_seen_at),
  enrichedAt: strNullable(r.enriched_at),
});

export class D1PathRepository implements PathRepository {
  constructor(private readonly db: SqlDatabase) {}

  async get(id: number) {
    const r = await this.db.prepare('SELECT * FROM paths WHERE id = ?').bind(id).first<Row>();
    return r ? pathRow(r) : null;
  }

  async getMany(ids: number[]) {
    const out: Path[] = [];
    for (const part of chunks([...new Set(ids)])) {
      const { results } = await this.db.prepare(`SELECT * FROM paths WHERE id IN ${placeholders(part.length)}`).bind(...part).all<Row>();
      out.push(...results.map(pathRow));
    }
    return out;
  }

  async find(ipHash: string, asHash: string | null) {
    const r = await this.db
      .prepare(`SELECT * FROM paths WHERE ip_hash = ? AND COALESCE(as_hash, '') = ?`)
      .bind(ipHash, asHash ?? '')
      .first<Row>();
    return r ? pathRow(r) : null;
  }

  async insertIfAbsent(p: PathInput): Promise<Inserted<number>> {
    const res = await this.db
      .prepare(
        `INSERT INTO paths (ip_hash, as_hash, hops, hop_count, first_seen_at, enriched_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT DO NOTHING`,
      )
      .bind(p.ipHash, p.asHash, toJson(p.hops), p.hopCount, p.firstSeenAt, p.enrichedAt)
      .run();
    if ((res.meta.changes ?? 0) > 0 && res.meta.last_row_id) return { id: num(res.meta.last_row_id), created: true };
    const existing = await this.find(p.ipHash, p.asHash);
    if (!existing) throw new Error('path insert failed');
    return { id: existing.id, created: false };
  }

  async setEnrichment(id: number, hops: Hop[], at: string) {
    await this.db.prepare('UPDATE paths SET hops = ?, enriched_at = ? WHERE id = ?').bind(toJson(hops), at, id).run();
  }

  async listUnenriched(limit: number) {
    const { results } = await this.db
      .prepare('SELECT * FROM paths WHERE enriched_at IS NULL ORDER BY id LIMIT ?')
      .bind(clampLimit(limit))
      .all<Row>();
    return results.map(pathRow);
  }
}

/* ---------- samples ---------- */

const sampleRow = (r: Row): Sample => ({
  id: num(r.id),
  measurementId: str(r.measurement_id),
  sourceId: str(r.source_id),
  targetId: str(r.target_id),
  regionId: str(r.region_id),
  mode: str(r.mode) as Sample['mode'],
  scheduledAt: str(r.scheduled_at),
  measuredAt: str(r.measured_at),
  status: str(r.status) as Sample['status'],
  pathId: numNullable(r.path_id),
  resolvedAddress: strNullable(r.resolved_address),
  reached: toBoolNullable(r.reached),
  lossPct: numNullable(r.loss_pct),
  rttAvgMs: numNullable(r.rtt_avg_ms),
  rttWorstMs: numNullable(r.rtt_worst_ms),
  probe: {
    asn: numNullable(r.probe_asn),
    city: strNullable(r.probe_city),
    country: strNullable(r.probe_country),
    network: strNullable(r.probe_network),
  },
  rawKey: strNullable(r.raw_key),
});

export class D1SampleRepository implements SampleRepository {
  constructor(private readonly db: SqlDatabase) {}

  async get(id: number) {
    const r = await this.db.prepare('SELECT * FROM samples WHERE id = ?').bind(id).first<Row>();
    return r ? sampleRow(r) : null;
  }

  async insertIfAbsent(s: SampleInput): Promise<Inserted<number>> {
    const res = await this.db
      .prepare(
        `INSERT INTO samples (measurement_id, source_id, target_id, region_id, mode, scheduled_at, measured_at, status, path_id,
           resolved_address, reached, loss_pct, rtt_avg_ms, rtt_worst_ms, probe_asn, probe_city, probe_country, probe_network, raw_key)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (measurement_id, source_id, target_id) DO NOTHING`,
      )
      .bind(
        s.measurementId,
        s.sourceId,
        s.targetId,
        s.regionId,
        s.mode,
        s.scheduledAt,
        s.measuredAt,
        s.status,
        s.pathId,
        s.resolvedAddress,
        bitNullable(s.reached),
        s.lossPct,
        s.rttAvgMs,
        s.rttWorstMs,
        s.probe.asn,
        s.probe.city,
        s.probe.country,
        s.probe.network,
        s.rawKey,
      )
      .run();
    if ((res.meta.changes ?? 0) > 0 && res.meta.last_row_id) return { id: num(res.meta.last_row_id), created: true };
    const r = await this.db
      .prepare('SELECT id FROM samples WHERE measurement_id = ? AND source_id = ? AND target_id = ?')
      .bind(s.measurementId, s.sourceId, s.targetId)
      .first<Row>();
    if (!r) throw new Error('sample insert failed');
    return { id: num(r.id), created: false };
  }

  private async listWhere(base: { sql: string; params: unknown[] }[], range: TimeRange, page?: PageRequest): Promise<Page<Sample>> {
    const limit = clampLimit(page?.limit);
    const w = where([
      ...base,
      cond('measured_at >= ? AND measured_at <= ?', range.from, range.to),
      keysetClause(page, 'measured_at', 'id', 'asc'),
    ]);
    const { results } = await this.db
      .prepare(`SELECT * FROM samples ${w.sql} ORDER BY measured_at, id LIMIT ?`)
      .bind(...w.params, limit + 1)
      .all<Row>();
    return toPage(results.map(sampleRow), limit, (s) => ({ k: s.measuredAt, id: s.id }));
  }

  listForPair(sourceId: string, targetId: string, range: TimeRange, page?: PageRequest) {
    return this.listWhere([cond('source_id = ? AND target_id = ?', sourceId, targetId)], range, page);
  }

  listForRegion(regionId: string, range: TimeRange, page?: PageRequest) {
    return this.listWhere([cond('region_id = ?', regionId)], range, page);
  }

  async latestPerPair(campaignId: string, at: string, lookbackMinutes: number) {
    const from = new Date(Date.parse(at) - lookbackMinutes * 60_000).toISOString();
    const { results } = await this.db
      .prepare(
        `SELECT s.* FROM samples s
         JOIN (
           SELECT s2.source_id, s2.target_id, MAX(s2.measured_at) AS m
           FROM samples s2 JOIN targets t ON t.id = s2.target_id
           WHERE t.campaign_id = ? AND s2.measured_at <= ? AND s2.measured_at >= ?
           GROUP BY s2.source_id, s2.target_id
         ) latest ON latest.source_id = s.source_id AND latest.target_id = s.target_id AND latest.m = s.measured_at
         ORDER BY s.source_id, s.target_id, s.id
         LIMIT 10000`,
      )
      .bind(campaignId, at, from)
      .all<Row>();
    // Keep one row per pair if two samples share the same timestamp.
    const seen = new Set<string>();
    return results.map(sampleRow).filter((s) => {
      const k = `${s.sourceId}|${s.targetId}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  }

  async setPath(sampleId: number, pathId: number) {
    await this.db.prepare('UPDATE samples SET path_id = ? WHERE id = ?').bind(pathId, sampleId).run();
  }

  async previousForPair(sourceId: string, targetId: string, before: string) {
    const r = await this.db
      .prepare(
        `SELECT * FROM samples WHERE source_id = ? AND target_id = ? AND measured_at < ?
         ORDER BY measured_at DESC, id DESC LIMIT 1`,
      )
      .bind(sourceId, targetId, before)
      .first<Row>();
    return r ? sampleRow(r) : null;
  }
}

/* ---------- measurements ---------- */

const measurementRow = (r: Row): Measurement => ({
  id: str(r.id),
  providerRef: str(r.provider_ref),
  targetId: str(r.target_id),
  sourceIds: fromJson(r.source_ids),
  mode: str(r.mode) as Measurement['mode'],
  reason: str(r.reason) as Measurement['reason'],
  requestId: strNullable(r.request_id),
  requestedAt: str(r.requested_at),
  status: str(r.status) as Measurement['status'],
  attempts: num(r.attempts),
  nextFetchAt: strNullable(r.next_fetch_at),
  error: strNullable(r.error),
});

export class D1MeasurementRepository implements MeasurementRepository {
  constructor(private readonly db: SqlDatabase) {}

  async get(id: string) {
    const r = await this.db.prepare('SELECT * FROM measurements WHERE id = ?').bind(id).first<Row>();
    return r ? measurementRow(r) : null;
  }

  async create(m: Measurement) {
    await this.db
      .prepare(
        `INSERT INTO measurements (id, provider_ref, target_id, source_ids, mode, reason, request_id, requested_at, status, attempts, next_fetch_at, error)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
      )
      .bind(m.id, m.providerRef, m.targetId, toJson(m.sourceIds), m.mode, m.reason, m.requestId, m.requestedAt, m.status, m.attempts, m.nextFetchAt, m.error)
      .run();
  }

  async listDue(now: string, limit: number) {
    const { results } = await this.db
      .prepare(
        `SELECT * FROM measurements WHERE status = 'pending' AND (next_fetch_at IS NULL OR next_fetch_at <= ?)
         ORDER BY next_fetch_at, id LIMIT ?`,
      )
      .bind(now, clampLimit(limit))
      .all<Row>();
    return results.map(measurementRow);
  }

  async listByRequest(requestId: string) {
    const { results } = await this.db
      .prepare('SELECT * FROM measurements WHERE request_id = ? ORDER BY requested_at, id LIMIT 100')
      .bind(requestId)
      .all<Row>();
    return results.map(measurementRow);
  }

  async markFetched(id: string, _at: string) {
    await this.db
      .prepare(`UPDATE measurements SET status = 'fetched', attempts = attempts + 1, next_fetch_at = NULL, error = NULL WHERE id = ?`)
      .bind(id)
      .run();
  }

  async reschedule(id: string, nextFetchAt: string | null, error: string | null) {
    await this.db
      .prepare(
        `UPDATE measurements SET attempts = attempts + 1, next_fetch_at = ?, error = ?,
           status = CASE WHEN ? IS NULL THEN 'failed' ELSE status END
         WHERE id = ?`,
      )
      .bind(nextFetchAt, error, nextFetchAt, id)
      .run();
  }
}
