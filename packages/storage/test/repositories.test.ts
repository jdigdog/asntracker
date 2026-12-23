import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { asHash, examples, ipHash, type Event, type Hop, type Repositories, type SampleInput } from '@routemon/contracts';
import { createTestDb, migrationFiles } from '@routemon/contracts/testing';
import { beforeEach, describe, expect, it } from 'vitest';
import { MAX_UPDATE_BATCH, createRepositories, createSettingsReader, loadSeed } from '../src/index';

const seed = JSON.parse(readFileSync(join(import.meta.dirname, '../../../seed/campaign-1.json'), 'utf8'));
const NOW = '2027-01-09T17:00:00Z';
let ids = 0;

let repos: Repositories;
let campaignId: string;
let regionId: string;
let targetId: string;
let sourceId: string;

beforeEach(async () => {
  repos = createRepositories(createTestDb(), { newId: () => `id-${++ids}` });
  await loadSeed(repos, seed, { now: '2026-12-18T00:00:00Z' });
  campaignId = seed.campaign.id;
  const t = (await repos.targets.list({ campaignId }, { limit: 1 })).items[0]!;
  targetId = t.id;
  regionId = t.regionId;
  sourceId = (await repos.sources.list(campaignId))[0]!.id;
});

const hops: Hop[] = examples.examplePath.hops;

async function insertPath(h = hops) {
  return repos.paths.insertIfAbsent({ ipHash: await ipHash(h), asHash: await asHash(h), hops: h, hopCount: h.length, firstSeenAt: NOW, enrichedAt: null });
}

function sample(over: Partial<SampleInput> = {}): SampleInput {
  return {
    measurementId: 'm-1', sourceId, targetId, regionId, mode: 'window', scheduledAt: NOW, measuredAt: '2027-01-09T17:00:30Z',
    status: 'ok', pathId: null, resolvedAddress: '192.0.2.10', reached: true, lossPct: 0, rttAvgMs: 10, rttWorstMs: 12,
    probe: { asn: 64501, city: 'Metro A', country: 'ZZ', network: 'Example' }, rawKey: null, ...over,
  };
}

describe('config repositories', () => {
  it('lists targets with keyset pagination and filters', async () => {
    const first = await repos.targets.list({ campaignId }, { limit: 7 });
    expect(first.items).toHaveLength(7);
    const second = await repos.targets.list({ campaignId }, { limit: 7, cursor: first.nextCursor! });
    const third = await repos.targets.list({ campaignId }, { limit: 7, cursor: second.nextCursor! });
    expect(third.nextCursor).toBeNull();
    const all = [...first.items, ...second.items, ...third.items].map((t) => t.id);
    expect(new Set(all).size).toBe(20);
    expect((await repos.targets.list({ regionId })).items.every((t) => t.regionId === regionId)).toBe(true);
    await expect(repos.targets.list({}, { cursor: 'garbage!' })).rejects.toThrow(/cursor/);
  });

  it('updates, changes state and reports samples', async () => {
    const t = await repos.targets.update(targetId, { port: 5061, enabled: false, baselineEpoch: 1 });
    expect(t).toMatchObject({ port: 5061, enabled: false, baselineEpoch: 1 });
    await repos.targets.setState(targetId, 'active', NOW);
    expect((await repos.targets.get(targetId))!.state).toBe('active');
    expect(await repos.targets.hasSamples(targetId)).toBe(false);
    await repos.samples.insertIfAbsent(sample());
    expect(await repos.targets.hasSamples(targetId)).toBe(true);
  });

  it('records the probe that ran for a source', async () => {
    await repos.sources.recordProbe(sourceId, { asn: 64501, city: 'Metro A', country: 'ZZ', network: 'Example' }, NOW);
    expect((await repos.sources.get(sourceId))!.lastProbe).toEqual({ asn: 64501, city: 'Metro A', country: 'ZZ', network: 'Example', at: NOW });
  });
});

describe('data repositories', () => {
  it('de-duplicates paths on ip_hash plus as_hash', async () => {
    const a = await insertPath();
    expect(a.created).toBe(true);
    expect(await insertPath()).toEqual({ id: a.id, created: false });
    const flipped = hops.map((h) => (h.ttl === 4 ? { ...h, asn: 64496 } : h));
    const b = await insertPath(flipped);
    expect(b.created).toBe(true);
    expect(b.id).not.toBe(a.id);
    const found = await repos.paths.find(await ipHash(flipped), await asHash(flipped));
    expect(found!.id).toBe(b.id);
    expect((await repos.paths.listUnenriched(10)).length).toBe(2);
    await repos.paths.setEnrichment(a.id, hops, NOW);
    expect((await repos.paths.get(a.id))!.enrichedAt).toBe(NOW);
    expect((await repos.paths.getMany([a.id, b.id, a.id])).length).toBe(2);
  });

  it('de-duplicates samples and pages them by time', async () => {
    const p = await insertPath();
    const first = await repos.samples.insertIfAbsent(sample({ pathId: p.id }));
    expect(await repos.samples.insertIfAbsent(sample({ pathId: p.id }))).toEqual({ id: first.id, created: false });
    for (let i = 1; i <= 4; i++) {
      await repos.samples.insertIfAbsent(sample({ measurementId: `m-${i + 1}`, measuredAt: `2027-01-09T17:0${i * 2}:30Z` }));
    }
    const range = { from: '2027-01-09T16:00:00Z', to: '2027-01-09T18:00:00Z' };
    const page = await repos.samples.listForPair(sourceId, targetId, range, { limit: 3 });
    expect(page.items).toHaveLength(3);
    const rest = await repos.samples.listForRegion(regionId, range, { limit: 3, cursor: page.nextCursor! });
    expect(rest.items).toHaveLength(2);
    expect(rest.nextCursor).toBeNull();
    const latest = await repos.samples.latestPerPair(campaignId, '2027-01-09T17:07:00Z', 60);
    expect(latest.map((s) => s.measuredAt)).toEqual(['2027-01-09T17:06:30Z']);
    const prev = await repos.samples.previousForPair(sourceId, targetId, '2027-01-09T17:06:30Z');
    expect(prev!.measuredAt).toBe('2027-01-09T17:04:30Z');
    await repos.samples.setPath(prev!.id, p.id);
    expect((await repos.samples.get(prev!.id))!.pathId).toBe(p.id);
    expect((await repos.samples.get(first.id))!.probe.city).toBe('Metro A');
  });

  it('tracks pending measurements through fetch and failure', async () => {
    const m = { id: 'm1', providerRef: 'p1', targetId, sourceIds: [sourceId], mode: 'adhoc' as const, reason: 'adhoc' as const, requestId: 'req-1', requestedAt: NOW, status: 'pending' as const, attempts: 0, nextFetchAt: '2027-01-09T17:01:00Z', error: null };
    await repos.measurements.create(m);
    await repos.measurements.create({ ...m, id: 'm2', requestId: null, nextFetchAt: '2027-01-09T17:10:00Z' });
    expect((await repos.measurements.listDue('2027-01-09T17:02:00Z', 10)).map((x) => x.id)).toEqual(['m1']);
    await repos.measurements.reschedule('m1', '2027-01-09T17:03:00Z', 'still running');
    expect((await repos.measurements.get('m1'))!.attempts).toBe(1);
    await repos.measurements.markFetched('m1', NOW);
    await repos.measurements.reschedule('m2', null, 'gave up');
    expect((await repos.measurements.get('m1'))!.status).toBe('fetched');
    expect((await repos.measurements.get('m2'))!.status).toBe('failed');
    expect((await repos.measurements.listByRequest('req-1')).map((x) => x.id)).toEqual(['m1']);
  });
});

describe('bgp repositories', () => {
  const state = { ...examples.exampleBgpState, regionId: null as string | null };
  it('stores states and returns the latest before an instant', async () => {
    const { id: _id, ...input } = state;
    await repos.bgpStates.insert({ ...input, polledAt: '2027-01-09T17:00:00Z' });
    const second = await repos.bgpStates.insert({ ...input, polledAt: '2027-01-09T17:01:00Z', origins: [{ asn: 64500, peerShare: 1 }] });
    expect((await repos.bgpStates.latest(input.prefix))!.id).toBe(second);
    expect((await repos.bgpStates.latest(input.prefix, '2027-01-09T17:01:00Z'))!.polledAt).toBe('2027-01-09T17:00:00Z');
    expect((await repos.bgpStates.get(second))!.origins).toEqual([{ asn: 64500, peerShare: 1 }]);
    const page = await repos.bgpStates.listForPrefix(input.prefix, { from: '2027-01-09T16:00:00Z', to: '2027-01-09T18:00:00Z' });
    expect(page.items).toHaveLength(2);
  });

  it('inserts update batches idempotently, buckets them and counts AS paths', async () => {
    const u = (i: number, kind: 'announce' | 'withdraw') => ({
      messageKey: `k${i}`, observedAt: `2027-01-09T17:0${i}:10.000Z`, collector: 'c1', peerAsn: 64510, peerAddress: null,
      prefix: '192.0.2.0/24', kind, asPath: kind === 'announce' ? [64510, 64496, 64500] : [], regionId,
    });
    const ids1 = await repos.bgpUpdates.insertBatch([u(1, 'announce'), u(2, 'withdraw'), u(3, 'announce')]);
    expect(ids1).toHaveLength(3);
    const ids2 = await repos.bgpUpdates.insertBatch([u(1, 'announce'), u(4, 'announce')]);
    expect(ids2).toHaveLength(1);
    expect((await repos.bgpUpdates.getMany([...ids1, ...ids2])).length).toBe(4);
    const buckets = await repos.bgpUpdates.bucketsForRegion(regionId, { from: '2027-01-09T17:00:00Z', to: '2027-01-09T18:00:00Z' }, 5);
    expect(buckets).toEqual([{ at: '2027-01-09T17:00:00.000Z', announcements: 3, withdrawals: 1 }]);
    expect(await repos.bgpUpdates.asPathsForPrefix('192.0.2.0/24', { from: '2027-01-09T17:00:00Z', to: '2027-01-09T18:00:00Z' }, 10)).toEqual([
      { asPath: [64510, 64496, 64500], count: 3 },
    ]);
    await expect(repos.bgpUpdates.insertBatch(Array.from({ length: MAX_UPDATE_BATCH + 1 }, (_, i) => u(i, 'announce')))).rejects.toThrow();
  });

  it('maintains the watch list and coverage gaps', async () => {
    const base = { campaignId, parentRange: '52.129.96.0/20', regionId: null, origin: 'discovered' as const, firstSeenAt: NOW, lastSeenAt: NOW, active: true };
    await repos.watchedPrefixes.upsert({ ...base, prefix: '52.129.96.0/24' });
    await repos.watchedPrefixes.upsert({ ...base, prefix: '52.129.97.0/24' });
    await repos.watchedPrefixes.assignRegion(campaignId, '52.129.96.0/24', regionId);
    expect(await repos.watchedPrefixes.deactivateMissing(campaignId, '52.129.96.0/20', ['52.129.96.0/24'], NOW)).toBe(1);
    const active = await repos.watchedPrefixes.list(campaignId, { activeOnly: true });
    expect(active.map((p) => [p.prefix, p.regionId])).toEqual([['52.129.96.0/24', regionId]]);

    const gap = await repos.coverageGaps.open('stream', NOW, 'disconnect');
    expect((await repos.coverageGaps.openGap('stream'))!.id).toBe(gap.id);
    await repos.coverageGaps.close(gap.id, '2027-01-09T17:05:00Z');
    expect(await repos.coverageGaps.openGap('stream')).toBeNull();
    expect(await repos.coverageGaps.listForRange({ from: '2027-01-09T17:04:00Z', to: '2027-01-09T17:10:00Z' })).toHaveLength(1);
    expect(await repos.coverageGaps.listForRange({ from: '2027-01-09T17:06:00Z', to: '2027-01-09T17:10:00Z' })).toHaveLength(0);
  });
});

describe('detection repositories', () => {
  it('never overwrites a frozen baseline', async () => {
    const b = { sourceId, targetId, epoch: 0, computedAt: NOW, frozen: false, asHashes: [{ hash: 'h1', share: 1 }], pathBasis: 'enriched' as const, lossPct: { p50: 0, p95: 0 }, rttMs: { p50: 10, p95: 11 }, sampleCount: 48 };
    await repos.baselines.upsert(b);
    expect(await repos.baselines.freeze([targetId])).toBe(1);
    await repos.baselines.upsert({ ...b, asHashes: [{ hash: 'h2', share: 1 }] });
    expect((await repos.baselines.get(sourceId, targetId, 0))!.asHashes).toEqual([{ hash: 'h1', share: 1 }]);
    expect((await repos.baselines.get(sourceId, targetId, 0))!.pathBasis).toBe('enriched');
  });

  it('stores events idempotently and groups them into incidents', async () => {
    const e: Event = { ...examples.exampleEvent, campaignId, regionId, sourceId, targetId, incidentId: null };
    expect((await repos.events.insertIfAbsent(e)).created).toBe(true);
    expect((await repos.events.insertIfAbsent(e)).created).toBe(false);
    const inc = { id: 'inc-1', campaignId, regionId, openedAt: e.occurredAt, anchorEventId: null };
    expect((await repos.incidents.open(inc)).created).toBe(true);
    expect((await repos.incidents.open(inc)).created).toBe(false);
    await repos.events.assignIncident([e.id], 'inc-1');
    await repos.incidents.setAnchor('inc-1', e.id);
    expect((await repos.events.list({ incidentId: 'inc-1' })).items.map((x) => x.id)).toEqual([e.id]);
    expect((await repos.events.list({ types: ['LOSS'] })).items).toEqual([]);
    expect((await repos.incidents.findOpen(regionId))!.anchorEventId).toBe(e.id);
    const summary = { ...examples.exampleSummary, incidentId: 'inc-1', campaignId };
    await repos.incidents.close('inc-1', '2027-01-09T17:20:00Z', summary);
    expect(await repos.incidents.findOpen(regionId)).toBeNull();
    await repos.incidents.setNarrative('inc-1', { narrative: 'text', narrativeStatus: 'generated', narrativeInput: summary, narrativeModel: 'm', promptVersion: 'v1' });
    const got = await repos.incidents.get('inc-1');
    expect(got).toMatchObject({ status: 'closed', narrative: 'text', narrativeStatus: 'generated' });
    expect(got!.summary).toEqual(summary);
    expect((await repos.incidents.list({ campaignId, status: 'closed' })).items).toHaveLength(1);
  });

  it('validates settings through the reader', async () => {
    const reader = createSettingsReader(repos.settings);
    expect(await reader.get('detect.incident.group_minutes')).toBe(5);
    await repos.settings.set('detect.incident.group_minutes', 'five', 'admin', NOW);
    await expect(createSettingsReader(repos.settings).get('detect.incident.group_minutes')).rejects.toThrow();
    await expect(createSettingsReader(repos.settings).all()).rejects.toThrow(/settings invalid/);
  });

  it('appends and filters the audit log newest first', async () => {
    await repos.auditLog.append({ ...examples.exampleAudit, at: '2027-01-01T00:00:00Z' });
    await repos.auditLog.append({ ...examples.exampleAudit, at: '2027-01-02T00:00:00Z', user: 'other@example.net' });
    const all = await repos.auditLog.list({});
    expect(all.items.map((a) => a.at)).toEqual(['2027-01-02T00:00:00Z', '2027-01-01T00:00:00Z']);
    expect((await repos.auditLog.list({ user: 'other@example.net' })).items).toHaveLength(1);
    expect(all.items[1]!.before).toEqual({ port: 3478 });
  });

  it('filters the audit log by action', async () => {
    await repos.auditLog.append({ ...examples.exampleAudit, at: '2027-01-01T00:00:00Z', action: 'update' });
    await repos.auditLog.append({ ...examples.exampleAudit, at: '2027-01-02T00:00:00Z', action: 'delete' });
    await repos.auditLog.append({ ...examples.exampleAudit, at: '2027-01-03T00:00:00Z', action: 'update' });
    const got = await repos.auditLog.list({ action: 'delete' });
    expect(got.items.map((a) => a.at)).toEqual(['2027-01-02T00:00:00Z']);
    // Applied before paging: the first page of one holds the match, not the newer update.
    const page = await repos.auditLog.list({ action: 'delete' }, { limit: 1 });
    expect(page.items.map((a) => a.at)).toEqual(['2027-01-02T00:00:00Z']);
  });

  it('gives a defaulted key its default when the row is missing', async () => {
    const empty = createSettingsReader(createRepositories(createTestDb()).settings);
    expect(await empty.get('detect.baseline.lookback_days')).toBe(14);
    expect(await empty.get('admin.resolver.doh_url')).toBeNull();
    await expect(empty.get('detect.incident.group_minutes')).rejects.toThrow(/not set/);
  });

  it('reads all settings from a D1 that predates the defaulted keys', async () => {
    const db = createRepositories(createTestDb()).settings;
    for (const s of await repos.settings.getAll()) {
      if (!['access.admin_emails', 'access.public_read', 'admin.resolver.doh_url', 'detect.loss.baseline_since', 'detect.baseline.lookback_days'].includes(s.key)) {
        await db.set(s.key, s.value, s.updatedBy, s.updatedAt);
      }
    }
    const all = await createSettingsReader(db).all();
    expect(all['access.admin_emails']).toEqual([]);
    expect(all['admin.resolver.doh_url']).toBeNull();
    expect(all['detect.baseline.lookback_days']).toBe(14);
  });

  it('replaces an invalid defaulted value with its default and keeps reading', async () => {
    await repos.settings.set('detect.loss.baseline_since', 'yesterday', 'admin', NOW);
    await repos.settings.set('access.admin_emails', 'ops@example.net', 'admin', NOW);
    await repos.settings.set('admin.resolver.doh_url', 'http://dns.example.net/dns-query', 'admin', NOW);
    const warned: string[] = [];
    const reader = createSettingsReader(repos.settings, (key) => warned.push(key));
    const all = await reader.all();
    expect(all['detect.loss.baseline_since']).toBeNull();
    expect(all['access.admin_emails']).toEqual([]);
    expect(all['admin.resolver.doh_url']).toBeNull();
    expect(all['detect.incident.group_minutes']).toBe(5);
    expect(warned.sort()).toEqual(['access.admin_emails', 'admin.resolver.doh_url', 'detect.loss.baseline_since']);
    const once: string[] = [];
    const fresh = createSettingsReader(repos.settings, (key) => once.push(key));
    expect(await fresh.get('detect.loss.baseline_since')).toBeNull();
    expect(await fresh.get('detect.loss.baseline_since')).toBeNull();
    expect(once).toEqual(['detect.loss.baseline_since']);
  });
});

describe('generic resource store', () => {
  const def = { ...examples.exampleTargetsResource };

  it('lists, gets, creates, updates and exports through a definition', async () => {
    const page = await repos.resources.list(def, { regionId }, { limit: 5 });
    expect(page.items.length).toBeGreaterThan(0);
    expect(page.items[0]).toHaveProperty('host');
    const created = await repos.resources.create(
      { ...def, fields: [...def.fields, ...extraTargetFields] },
      { host: 'new.example.net', regionId, protocol: 'TCP', port: 3478, state: 'learning', campaignId, probeType: 'mtr', baselineEpoch: 0, stateChangedAt: NOW, createdAt: NOW, updatedAt: NOW },
    );
    expect(created.id).toMatch(/^id-/);
    const updated = await repos.resources.update(def, String(created.id), { port: 5061 });
    expect(updated!.port).toBe(5061);
    expect((await repos.resources.exportAll(def)).length).toBe(21);
    await expect(repos.resources.list(def, { port: 1 })).rejects.toThrow(/not filterable/);
    await expect(repos.resources.update(def, String(created.id), { nope: 1 })).rejects.toThrow(/unknown field/);
  });

  it('retires referenced rows and deletes unreferenced ones', async () => {
    await repos.samples.insertIfAbsent(sample());
    expect(await repos.resources.remove(def, targetId, NOW)).toBe('retired');
    expect((await repos.targets.get(targetId))!.state).toBe('retired');
    const other = (await repos.targets.list({ campaignId })).items.find((t) => t.id !== targetId)!;
    expect(await repos.resources.remove(def, other.id, NOW)).toBe('deleted');
    expect(await repos.resources.remove(def, other.id, NOW)).toBe('not_found');
  });

  it('refuses definitions with unsafe identifiers', async () => {
    await expect(repos.resources.list({ ...def, table: 'targets; DROP TABLE targets' }, {})).rejects.toThrow();
  });
});

const extraTargetFields = [
  { name: 'campaignId', column: 'campaign_id', type: 'string' as const, label: 'Campaign', required: true, readOnly: true, listed: false, filterable: false },
  { name: 'probeType', column: 'probe_type', type: 'string' as const, label: 'Probe', required: true, readOnly: false, listed: false, filterable: false },
  { name: 'baselineEpoch', column: 'baseline_epoch', type: 'integer' as const, label: 'Epoch', required: true, readOnly: true, listed: false, filterable: false },
  { name: 'stateChangedAt', column: 'state_changed_at', type: 'timestamp' as const, label: 'State changed', required: true, readOnly: true, listed: false, filterable: false },
  { name: 'createdAt', column: 'created_at', type: 'timestamp' as const, label: 'Created', required: true, readOnly: true, listed: false, filterable: false },
  { name: 'updatedAt', column: 'updated_at', type: 'timestamp' as const, label: 'Updated', required: true, readOnly: true, listed: false, filterable: false },
];

describe('lookup quotas', () => {
  const W1 = '2027-01-09T17:00:00.000Z';
  const W2 = '2027-01-09T17:05:00.000Z';
  const OLD = '2027-01-08T17:00:00.000Z';

  it('grants up to the cap per window and key, then nothing', async () => {
    const q = repos.lookupQuotas;
    expect(await q.take('k', W1, 25, 30, OLD)).toBe(25);
    expect(await q.take('k', W1, 25, 30, OLD)).toBe(5);
    expect(await q.take('k', W1, 25, 30, OLD)).toBe(0);
    expect(await q.take('other', W1, 3, 30, OLD)).toBe(3);
    expect(await q.take('k', W2, 10, 30, OLD)).toBe(10);
    expect(await q.take('k', W2, 0, 30, OLD)).toBe(0);
    // A lowered cap grants nothing past what is already spent.
    expect(await q.take('k', W2, 5, 8, OLD)).toBe(0);
    // A first take is capped too.
    expect(await q.take('k3', W1, 50, 4, OLD)).toBe(4);
  });

  it('prunes windows of the key older than pruneBefore', async () => {
    const q = repos.lookupQuotas;
    expect(await q.take('k', OLD, 5, 5, '2027-01-01T00:00:00.000Z')).toBe(5);
    expect(await q.take('k', W1, 1, 5, W1)).toBe(1);
    // The old window was deleted, so it starts over if asked again.
    expect(await q.take('k', OLD, 5, 5, '2027-01-01T00:00:00.000Z')).toBe(5);
  });
});

describe('asn sightings', () => {
  const P = '192.0.2.0/24';
  const t = (m: number) => `2027-01-09T17:${String(m).padStart(2, '0')}:00.000Z`;

  it('records polls, marks a sighting gone when a poll stops seeing it, and clears it when seen again', async () => {
    const s = repos.asnSightings;
    await s.recordPoll({ prefix: P, regionId, polledAt: '2027-01-09T17:01:00Z', seen: [{ asn: 64500, peerShare: null }] });
    await s.recordPoll({ prefix: P, regionId, polledAt: t(2), seen: [{ asn: 64500, peerShare: 0.75 }, { asn: 64501, peerShare: null }] });
    let rows = await s.list([64500, 64501, 64502], 100);
    expect(rows.map((r) => [r.asn, r.firstSeenAt, r.liveSince, r.lastSeenAt, r.asOrigin, r.everAsOrigin, r.peerShare, r.goneAt])).toEqual([
      [64500, t(1), t(1), t(2), true, true, 0.75, null],
      [64501, t(2), t(2), t(2), false, false, null, null],
    ]);

    await s.recordPoll({ prefix: P, regionId, polledAt: t(3), seen: [{ asn: 64501, peerShare: null }] });
    rows = await s.list([64500], 100);
    expect(rows[0]).toMatchObject({ asn: 64500, lastSeenAt: t(2), goneAt: t(3), asOrigin: true, everAsOrigin: true });

    // A later "gone" poll keeps the first goneAt; an older poll lowers firstSeenAt only.
    await s.recordPoll({ prefix: P, regionId, polledAt: t(4), seen: [] });
    await s.recordPoll({ prefix: P, regionId, polledAt: t(0), seen: [{ asn: 64500, peerShare: 1 }] });
    rows = await s.list([64500, 64501], 100);
    expect(rows.find((r) => r.asn === 64500)).toMatchObject({ goneAt: t(3), firstSeenAt: t(0), liveSince: t(0), lastSeenAt: t(2), peerShare: 0.75 });
    expect(rows.find((r) => r.asn === 64501)).toMatchObject({ goneAt: t(4) });

    await s.recordPoll({ prefix: P, regionId, polledAt: t(5), seen: [{ asn: 64500, peerShare: null }] });
    expect((await s.list([64500], 100))[0]).toMatchObject({ lastSeenAt: t(5), liveSince: t(5), firstSeenAt: t(0), goneAt: null, asOrigin: false, everAsOrigin: true, peerShare: null });
    // Other prefixes are untouched.
    await s.recordPoll({ prefix: '198.51.100.0/24', regionId: null, polledAt: t(6), seen: [] });
    expect((await s.list([64500], 100))[0]!.goneAt).toBeNull();
    expect(await s.list([], 100)).toEqual([]);
  });

  it('a late poll between the last sighting and goneAt does not reopen the sighting', async () => {
    const s = repos.asnSightings;
    await s.recordPoll({ prefix: P, regionId, polledAt: t(2), seen: [{ asn: 64500, peerShare: null }] });
    await s.recordPoll({ prefix: P, regionId, polledAt: t(5), seen: [] });
    await s.recordPoll({ prefix: P, regionId, polledAt: t(4), seen: [{ asn: 64500, peerShare: null }] });
    expect((await s.list([64500], 10))[0]).toMatchObject({ lastSeenAt: t(4), liveSince: t(2), goneAt: t(5) });
  });

  it('refuses more ASNs than one D1 statement can bind', async () => {
    const seen = Array.from({ length: 91 }, (_, i) => ({ asn: 64500 + i, peerShare: null }));
    await expect(repos.asnSightings.recordPoll({ prefix: P, regionId, polledAt: t(1), seen })).rejects.toThrow(/at most 90/);
  });
});

describe('migration 0005', () => {
  it('backfills sightings from stored polls, closing pairs the latest poll no longer shows', async () => {
    const db = createTestDb({ migrate: false });
    const files = migrationFiles();
    for (const m of files.filter((f) => f.name < '0005')) db.exec(m.sql);
    const insert = (prefix: string, at: string, origins: unknown, seen: number[]) =>
      db.sqlite
        .prepare(
          `INSERT INTO bgp_state (prefix, region_id, polled_at, origins, distinct_path_count, peer_count, collector_count, campaign_asn_present, campaign_asns_seen)
           VALUES (?, NULL, ?, ?, 1, 1, 1, ?, ?)`,
        )
        .run(prefix, at, JSON.stringify(origins), seen.length > 0 ? 1 : 0, JSON.stringify(seen));
    insert('192.0.2.0/24', '2027-01-09T17:01:00Z', [{ asn: 64496, peerShare: 1 }], [64500]);
    insert('192.0.2.0/24', '2027-01-09T17:02:00Z', [{ asn: 64500, peerShare: 0.5 }, { asn: 64496, peerShare: 0.5 }], [64500]);
    insert('198.51.100.0/24', '2027-01-09T17:01:00Z', [{ asn: 64496, peerShare: 1 }], [64500]);
    insert('198.51.100.0/24', '2027-01-09T17:03:00Z', [{ asn: 64496, peerShare: 1 }], []);
    insert('198.51.100.0/24', '2027-01-09T17:04:00Z', [{ asn: 64496, peerShare: 1 }], []);
    for (const m of files.filter((f) => f.name >= '0005')) db.exec(m.sql);
    const rows = await createRepositories(db).asnSightings.list([64500], 10);
    expect(rows).toEqual([
      { asn: 64500, prefix: '192.0.2.0/24', regionId: null, firstSeenAt: '2027-01-09T17:01:00Z', liveSince: '2027-01-09T17:01:00Z', lastSeenAt: '2027-01-09T17:02:00Z', asOrigin: true, everAsOrigin: true, peerShare: 0.5, goneAt: null },
      { asn: 64500, prefix: '198.51.100.0/24', regionId: null, firstSeenAt: '2027-01-09T17:01:00Z', liveSince: '2027-01-09T17:01:00Z', lastSeenAt: '2027-01-09T17:01:00Z', asOrigin: false, everAsOrigin: false, peerShare: null, goneAt: '2027-01-09T17:03:00Z' },
    ]);
  });
});
