import type {
  Asn,
  AsnSighting,
  AsnSightingPoll,
  AsnSightingRepository,
  BgpState,
  BgpStateInput,
  BgpStateRepository,
  BgpUpdate,
  BgpUpdateInput,
  BgpUpdateRepository,
  CoverageFeed,
  CoverageGap,
  CoverageGapRepository,
  Page,
  PageRequest,
  SqlDatabase,
  TimeRange,
  UpdateBucket,
  WatchedPrefix,
  WatchedPrefixRepository,
} from '@routemon/contracts';
import {
  type Row,
  bit,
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
  toBool,
  toJson,
  toPage,
  where,
} from './util';

/* ---------- bgp_state ---------- */

const stateRow = (r: Row): BgpState => ({
  id: num(r.id),
  prefix: str(r.prefix),
  regionId: strNullable(r.region_id),
  polledAt: str(r.polled_at),
  origins: fromJson(r.origins),
  distinctPathCount: num(r.distinct_path_count),
  peerCount: num(r.peer_count),
  collectorCount: num(r.collector_count),
  campaignAsnPresent: toBool(r.campaign_asn_present),
  campaignAsnsSeen: fromJson(r.campaign_asns_seen),
  rawKey: strNullable(r.raw_key),
});

export class D1BgpStateRepository implements BgpStateRepository {
  constructor(private readonly db: SqlDatabase) {}

  async get(id: number) {
    const r = await this.db.prepare('SELECT * FROM bgp_state WHERE id = ?').bind(id).first<Row>();
    return r ? stateRow(r) : null;
  }

  async insert(s: BgpStateInput) {
    const res = await this.db
      .prepare(
        `INSERT INTO bgp_state (prefix, region_id, polled_at, origins, distinct_path_count, peer_count, collector_count,
           campaign_asn_present, campaign_asns_seen, raw_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        s.prefix,
        s.regionId,
        s.polledAt,
        toJson(s.origins),
        s.distinctPathCount,
        s.peerCount,
        s.collectorCount,
        bit(s.campaignAsnPresent),
        toJson(s.campaignAsnsSeen),
        s.rawKey,
      )
      .run();
    return num(res.meta.last_row_id);
  }

  async latest(prefix: string, before?: string) {
    const r = before
      ? await this.db
          .prepare('SELECT * FROM bgp_state WHERE prefix = ? AND polled_at < ? ORDER BY polled_at DESC, id DESC LIMIT 1')
          .bind(prefix, before)
          .first<Row>()
      : await this.db.prepare('SELECT * FROM bgp_state WHERE prefix = ? ORDER BY polled_at DESC, id DESC LIMIT 1').bind(prefix).first<Row>();
    return r ? stateRow(r) : null;
  }

  private async listWhere(base: { sql: string; params: unknown[] }, range: TimeRange, page?: PageRequest): Promise<Page<BgpState>> {
    const limit = clampLimit(page?.limit);
    const w = where([base, cond('polled_at >= ? AND polled_at <= ?', range.from, range.to), keysetClause(page, 'polled_at', 'id', 'asc')]);
    const { results } = await this.db
      .prepare(`SELECT * FROM bgp_state ${w.sql} ORDER BY polled_at, id LIMIT ?`)
      .bind(...w.params, limit + 1)
      .all<Row>();
    return toPage(results.map(stateRow), limit, (s) => ({ k: s.polledAt, id: s.id }));
  }

  listForPrefix(prefix: string, range: TimeRange, page?: PageRequest) {
    return this.listWhere(cond('prefix = ?', prefix), range, page);
  }

  listForRegion(regionId: string, range: TimeRange, page?: PageRequest) {
    return this.listWhere(cond('region_id = ?', regionId), range, page);
  }
}

/* ---------- bgp_updates ---------- */

const updateRow = (r: Row): BgpUpdate => ({
  id: num(r.id),
  messageKey: str(r.message_key),
  observedAt: str(r.observed_at),
  collector: str(r.collector),
  peerAsn: num(r.peer_asn),
  peerAddress: strNullable(r.peer_address),
  prefix: str(r.prefix),
  kind: str(r.kind) as BgpUpdate['kind'],
  asPath: fromJson(r.as_path),
  regionId: strNullable(r.region_id),
});

/** Maximum rows per insertBatch call. */
export const MAX_UPDATE_BATCH = 500;

export class D1BgpUpdateRepository implements BgpUpdateRepository {
  constructor(private readonly db: SqlDatabase) {}

  async getMany(ids: number[]) {
    const out: BgpUpdate[] = [];
    for (const part of chunks([...new Set(ids)])) {
      const { results } = await this.db.prepare(`SELECT * FROM bgp_updates WHERE id IN ${placeholders(part.length)} ORDER BY id`).bind(...part).all<Row>();
      out.push(...results.map(updateRow));
    }
    return out;
  }

  async insertBatch(updates: BgpUpdateInput[]) {
    if (updates.length > MAX_UPDATE_BATCH) throw new Error(`insertBatch accepts at most ${MAX_UPDATE_BATCH} updates`);
    if (updates.length === 0) return [];
    const stmts = updates.map((u) =>
      this.db
        .prepare(
          `INSERT INTO bgp_updates (message_key, observed_at, collector, peer_asn, peer_address, prefix, kind, as_path, region_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (message_key) DO NOTHING RETURNING id`,
        )
        .bind(u.messageKey, u.observedAt, u.collector, u.peerAsn, u.peerAddress, u.prefix, u.kind, toJson(u.asPath), u.regionId),
    );
    const results = await this.db.batch<{ id: number }>(stmts);
    return results.flatMap((r) => r.results.map((x) => num(x.id)));
  }

  async listForPrefix(prefix: string, range: TimeRange, page?: PageRequest): Promise<Page<BgpUpdate>> {
    const limit = clampLimit(page?.limit);
    const w = where([
      cond('prefix = ?', prefix),
      cond('observed_at >= ? AND observed_at <= ?', range.from, range.to),
      keysetClause(page, 'observed_at', 'id', 'asc'),
    ]);
    const { results } = await this.db
      .prepare(`SELECT * FROM bgp_updates ${w.sql} ORDER BY observed_at, id LIMIT ?`)
      .bind(...w.params, limit + 1)
      .all<Row>();
    return toPage(results.map(updateRow), limit, (u) => ({ k: u.observedAt, id: u.id }));
  }

  async bucketsForRegion(regionId: string, range: TimeRange, bucketMinutes: number): Promise<UpdateBucket[]> {
    const size = Math.max(1, Math.floor(bucketMinutes)) * 60;
    const { results } = await this.db
      .prepare(
        `SELECT (CAST(strftime('%s', observed_at) AS INTEGER) / CAST(? AS INTEGER)) * CAST(? AS INTEGER) AS bucket,
                SUM(kind = 'announce') AS announcements, SUM(kind = 'withdraw') AS withdrawals
         FROM bgp_updates WHERE region_id = ? AND observed_at >= ? AND observed_at <= ?
         GROUP BY bucket ORDER BY bucket LIMIT 10000`,
      )
      .bind(size, size, regionId, range.from, range.to)
      .all<Row>();
    return results.map((r) => ({
      at: new Date(num(r.bucket) * 1000).toISOString(),
      announcements: num(r.announcements),
      withdrawals: num(r.withdrawals),
    }));
  }

  async asPathsForPrefix(prefix: string, range: TimeRange, limit: number) {
    const { results } = await this.db
      .prepare(
        `SELECT as_path, COUNT(*) AS n FROM bgp_updates
         WHERE prefix = ? AND kind = 'announce' AND observed_at >= ? AND observed_at <= ?
         GROUP BY as_path ORDER BY n DESC, as_path LIMIT ?`,
      )
      .bind(prefix, range.from, range.to, clampLimit(limit))
      .all<Row>();
    return results.map((r) => ({ asPath: fromJson<Asn[]>(r.as_path), count: num(r.n) }));
  }
}

/* ---------- watched_prefixes ---------- */

const watchedRow = (r: Row): WatchedPrefix => ({
  campaignId: str(r.campaign_id),
  prefix: str(r.prefix),
  parentRange: str(r.parent_range),
  regionId: strNullable(r.region_id),
  origin: str(r.origin) as WatchedPrefix['origin'],
  firstSeenAt: str(r.first_seen_at),
  lastSeenAt: str(r.last_seen_at),
  active: toBool(r.active),
});

export class D1WatchedPrefixRepository implements WatchedPrefixRepository {
  constructor(private readonly db: SqlDatabase) {}

  async list(campaignId: string, options?: { activeOnly?: boolean }) {
    const { results } = await this.db
      .prepare(`SELECT * FROM watched_prefixes WHERE campaign_id = ? ${options?.activeOnly ? 'AND active = 1' : ''} ORDER BY prefix LIMIT 5000`)
      .bind(campaignId)
      .all<Row>();
    return results.map(watchedRow);
  }

  async upsert(p: WatchedPrefix) {
    await this.db
      .prepare(
        `INSERT INTO watched_prefixes (campaign_id, prefix, parent_range, region_id, origin, first_seen_at, last_seen_at, active)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (campaign_id, prefix) DO UPDATE SET parent_range = excluded.parent_range, region_id = excluded.region_id,
           origin = excluded.origin, last_seen_at = excluded.last_seen_at, active = excluded.active`,
      )
      .bind(p.campaignId, p.prefix, p.parentRange, p.regionId, p.origin, p.firstSeenAt, p.lastSeenAt, bit(p.active))
      .run();
  }

  async assignRegion(campaignId: string, prefix: string, regionId: string | null) {
    await this.db.prepare('UPDATE watched_prefixes SET region_id = ? WHERE campaign_id = ? AND prefix = ?').bind(regionId, campaignId, prefix).run();
  }

  async deactivateMissing(campaignId: string, parentRange: string, seen: string[], at: string) {
    const keep = seen.length > 0 ? `AND prefix NOT IN ${placeholders(seen.length)}` : '';
    if (seen.length > 900) throw new Error('deactivateMissing: too many prefixes in one call');
    const res = await this.db
      .prepare(
        `UPDATE watched_prefixes SET active = 0, last_seen_at = ?
         WHERE campaign_id = ? AND parent_range = ? AND origin = 'discovered' AND active = 1 ${keep}`,
      )
      .bind(at, campaignId, parentRange, ...seen)
      .run();
    return res.meta.changes ?? 0;
  }
}

/* ---------- asn_sightings ---------- */

const sightingRow = (r: Row): AsnSighting => ({
  asn: num(r.asn),
  prefix: str(r.prefix),
  regionId: strNullable(r.region_id),
  firstSeenAt: str(r.first_seen_at),
  liveSince: str(r.live_since),
  lastSeenAt: str(r.last_seen_at),
  asOrigin: toBool(r.as_origin),
  everAsOrigin: toBool(r.ever_as_origin),
  peerShare: numNullable(r.peer_share),
  goneAt: strNullable(r.gone_at),
});

/** Most ASNs one poll can report: the gone UPDATE binds three more, inside D1's 100 per statement. */
const MAX_SEEN_PER_POLL = 90;

/** Same instant, one spelling: provider data times may or may not carry milliseconds. */
const canonical = (iso: string) => {
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? iso : new Date(ms).toISOString();
};

export class D1AsnSightingRepository implements AsnSightingRepository {
  constructor(private readonly db: SqlDatabase) {}

  async recordPoll(poll: AsnSightingPoll) {
    const seen = [...new Map(poll.seen.map((s) => [s.asn, s])).values()];
    if (seen.length > MAX_SEEN_PER_POLL) throw new Error(`recordPoll: at most ${MAX_SEEN_PER_POLL} ASNs per poll`);
    const at = canonical(poll.polledAt);
    // A poll older than the row's latest sighting only lowers first_seen_at (replays,
    // out-of-order ticks). A poll between the last sighting and gone_at does not reopen it; the
    // poller records polls in order, so a replay later than gone_at is not expected.
    const upserts = seen.map((s) =>
      this.db
        .prepare(
          `INSERT INTO asn_sightings (asn, prefix, region_id, first_seen_at, live_since, last_seen_at, as_origin, ever_as_origin, peer_share, gone_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
           ON CONFLICT (asn, prefix) DO UPDATE SET
             first_seen_at = MIN(asn_sightings.first_seen_at, excluded.first_seen_at),
             live_since = CASE
               WHEN excluded.last_seen_at < asn_sightings.last_seen_at THEN asn_sightings.live_since
               WHEN asn_sightings.gone_at IS NOT NULL AND excluded.last_seen_at >= asn_sightings.gone_at THEN excluded.live_since
               ELSE asn_sightings.live_since END,
             region_id = CASE WHEN excluded.last_seen_at >= asn_sightings.last_seen_at THEN excluded.region_id ELSE asn_sightings.region_id END,
             as_origin = CASE WHEN excluded.last_seen_at >= asn_sightings.last_seen_at THEN excluded.as_origin ELSE asn_sightings.as_origin END,
             peer_share = CASE WHEN excluded.last_seen_at >= asn_sightings.last_seen_at THEN excluded.peer_share ELSE asn_sightings.peer_share END,
             ever_as_origin = MAX(asn_sightings.ever_as_origin, excluded.ever_as_origin),
             gone_at = CASE WHEN asn_sightings.gone_at IS NOT NULL AND excluded.last_seen_at < asn_sightings.gone_at THEN asn_sightings.gone_at ELSE NULL END,
             last_seen_at = MAX(asn_sightings.last_seen_at, excluded.last_seen_at)`,
        )
        .bind(s.asn, poll.prefix, poll.regionId, at, at, at, bit(s.peerShare !== null), bit(s.peerShare !== null), s.peerShare),
    );
    const keep = seen.length > 0 ? `AND asn NOT IN ${placeholders(seen.length)}` : '';
    const gone = this.db
      .prepare(`UPDATE asn_sightings SET gone_at = ? WHERE prefix = ? AND gone_at IS NULL AND last_seen_at < ? ${keep}`)
      .bind(at, poll.prefix, at, ...seen.map((s) => s.asn));
    await this.db.batch([...upserts, gone]);
  }

  async list(asns: Asn[], limit: number) {
    const wanted = [...new Set(asns)];
    if (wanted.length === 0) return [];
    if (wanted.length > MAX_SEEN_PER_POLL) throw new Error(`list: at most ${MAX_SEEN_PER_POLL} ASNs`); // 90 ASNs + LIMIT = 91 binds
    const { results } = await this.db
      .prepare(`SELECT * FROM asn_sightings WHERE asn IN ${placeholders(wanted.length)} ORDER BY last_seen_at DESC, asn, prefix LIMIT ?`)
      .bind(...wanted, Math.max(1, Math.min(5000, Math.floor(limit))))
      .all<Row>();
    return results.map(sightingRow);
  }
}

/* ---------- coverage_gaps ---------- */

const gapRow = (r: Row): CoverageGap => ({
  id: str(r.id),
  feed: str(r.feed) as CoverageFeed,
  startedAt: str(r.started_at),
  endedAt: strNullable(r.ended_at),
  reason: str(r.reason),
});

export class D1CoverageGapRepository implements CoverageGapRepository {
  constructor(
    private readonly db: SqlDatabase,
    private readonly newId: () => string,
  ) {}

  async open(feed: CoverageFeed, startedAt: string, reason: string) {
    const gap: CoverageGap = { id: this.newId(), feed, startedAt, endedAt: null, reason };
    await this.db
      .prepare('INSERT INTO coverage_gaps (id, feed, started_at, ended_at, reason) VALUES (?, ?, ?, NULL, ?)')
      .bind(gap.id, feed, startedAt, reason)
      .run();
    return gap;
  }

  async close(id: string, endedAt: string) {
    await this.db.prepare('UPDATE coverage_gaps SET ended_at = ? WHERE id = ? AND ended_at IS NULL').bind(endedAt, id).run();
  }

  async listForRange(range: TimeRange, feed?: CoverageFeed) {
    const w = where([
      cond('started_at <= ? AND (ended_at IS NULL OR ended_at >= ?)', range.to, range.from),
      feed ? cond('feed = ?', feed) : cond(''),
    ]);
    const { results } = await this.db.prepare(`SELECT * FROM coverage_gaps ${w.sql} ORDER BY started_at, id LIMIT 5000`).bind(...w.params).all<Row>();
    return results.map(gapRow);
  }

  async openGap(feed: CoverageFeed) {
    const r = await this.db
      .prepare('SELECT * FROM coverage_gaps WHERE feed = ? AND ended_at IS NULL ORDER BY started_at DESC LIMIT 1')
      .bind(feed)
      .first<Row>();
    return r ? gapRow(r) : null;
  }
}

