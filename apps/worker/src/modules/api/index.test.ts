import { LookupFailedError, MODULE_NAMES, examples, reportDraftKey, type AsnNameLookup, type IncidentSummary, type ModuleContext, type RouteSpec } from '@routemon/contracts';
import { WINDOW_SCENARIO, loadJson } from '@routemon/contracts/fixtures';
import { captureLogger, createTestContext, createTestDb, fixedClock } from '@routemon/contracts/testing';
import { createRepositories, createSettingsReader, loadSeed } from '@routemon/storage';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ADMIN_EMAILS_KEY, PUBLIC_READ_KEY } from './access';
import { READ_ROUTES, createApiModule, module } from './index';
import { ASN_NAMES, CAPS, resetNameQuotaMarker } from './reads';
import {
  ADMIN,
  AUD,
  TEAM_DOMAIN,
  VIEWER,
  call,
  countingDb,
  generateKeys,
  localVerifier,
  seedScenario,
  signToken,
  type ExpectedEvent,
  type Scenario,
  type SeededIds,
  type TestKeys,
} from './testing';

const scenario = loadJson<Scenario>(`${WINDOW_SCENARIO}/scenario.json`);
const expectedEvents = loadJson<{ events: ExpectedEvent[] }>(`${WINDOW_SCENARIO}/expected-events.json`).events;
const expectedIncidents = loadJson<{ incidents: { anchorType: string; summary: IncidentSummary }[] }>(
  `${WINDOW_SCENARIO}/expected-incidents.json`,
).incidents;

const NOW = '2027-01-11T00:00:00Z';

let keys: TestKeys;
let otherKeys: TestKeys;
beforeAll(async () => {
  keys = await generateKeys('kid-1');
  otherKeys = await generateKeys('kid-1');
});

interface Harness {
  ctx: ModuleContext;
  db: ReturnType<typeof countingDb>;
  ids: SeededIds;
  api: ReturnType<typeof createApiModule>;
  verifier: ReturnType<typeof localVerifier>;
  viewer: string;
  admin: string;
  get(path: string, token?: string | null): ReturnType<typeof call>;
}

async function harness(now = NOW): Promise<Harness> {
  const db = countingDb(createTestDb());
  const repos = createRepositories(db);
  const ids = await seedScenario(repos, scenario, { events: expectedEvents, incidents: expectedIncidents }, loadSeed);
  await repos.targets.setState(ids.targetId, 'active', '2027-01-08T16:00:00Z');
  await repos.settings.set(ADMIN_EMAILS_KEY, [ADMIN], 'test', now);
  const ctx = createTestContext({
    repos,
    settings: createSettingsReader(repos.settings),
    clock: fixedClock(now),
    config: { environment: 'test', accessTeamDomain: TEAM_DOMAIN, accessAud: AUD },
  });
  const verifier = localVerifier(() => [keys.jwk]);
  const api = createApiModule({ verifier });
  const nowMs = Date.parse(now);
  const viewer = await signToken(keys, { email: VIEWER, nowMs });
  const admin = await signToken(keys, { email: ADMIN, nowMs });
  db.reset();
  return { ctx, db, ids, api, verifier, viewer, admin, get: (path, token = viewer) => call(api, ctx, 'GET', path, { token }) };
}

/** Validates a body against the route spec's schema for the status. */
function conforms(spec: RouteSpec, status: number, body: unknown) {
  const r = spec.responses[status];
  expect(r, `${spec.operationId} documents status ${status}`).toBeDefined();
  const parsed = r!.schema.safeParse(body);
  expect(parsed.success, `${spec.operationId} ${status}: ${parsed.success ? '' : JSON.stringify(parsed.error.issues.slice(0, 3))}`).toBe(true);
}

const spec = (operationId: string) => READ_ROUTES.find((r) => r.operationId === operationId)!;
const q = (o: Record<string, string>) => '?' + new URLSearchParams(o).toString();

describe('api module', () => {
  it('registers under its own name', () => {
    expect(module.name).toBe('api');
    expect(MODULE_NAMES).toContain(module.name);
  });

  it('serves every non-admin route of the contract table', () => {
    expect(READ_ROUTES.map((r) => r.operationId).sort()).toEqual(
      [
        'getAsPaths',
        'getCampaign',
        'getEventPaths',
        'getHealth',
        'getIncident',
        'getMe',
        'getMesh',
        'getRegionReport',
        'getRegionReportDraft',
        'getRegionTimeline',
        'getSamplePath',
        'getAsnAnnouncements',
        'listAsns',
        'listCampaigns',
        'listIncidents',
      ].sort(),
    );
  });

  it('leaves admin and unknown paths to other modules', async () => {
    const h = await harness();
    expect((await h.get('/api/admin/targets')).response).toBeNull();
    expect((await h.get('/api/ask')).response).toBeNull();
  });
});

describe('contract tests: every read route against a fixture-seeded D1', () => {
  const covered = new Set<string>();
  const check = async (h: Harness, operationId: string, path: string, status = 200) => {
    const res = await h.get(path);
    expect(res.status, `${operationId} ${path}: ${JSON.stringify(res.body)}`).toBe(status);
    conforms(spec(operationId), status, res.body);
    covered.add(operationId);
    return res.body;
  };

  it('health and me', async () => {
    const h = await harness();
    const health = await check(h, 'getHealth', '/api/health');
    expect(health).toMatchObject({ status: 'ok', environment: 'test', at: NOW.replace('Z', '.000Z') });
    expect(await check(h, 'getMe', '/api/me')).toEqual({ user: VIEWER, role: 'viewer' });
    expect((await h.get('/api/me', h.admin)).body).toEqual({ user: ADMIN, role: 'admin' });
  });

  it('campaigns', async () => {
    const h = await harness();
    const list = await check(h, 'listCampaigns', '/api/campaigns');
    expect(list.items.map((c: { id: string }) => c.id)).toEqual([h.ids.campaignId]);
    const detail = await check(h, 'getCampaign', `/api/campaigns/${encodeURIComponent(h.ids.campaignId)}`);
    expect(detail.regions).toHaveLength(3);
    const missing = await h.get('/api/campaigns/nope');
    expect(missing.status).toBe(404);
    conforms(spec('getCampaign'), 404, missing.body);
  });

  it('mesh state at an instant', async () => {
    const h = await harness();
    const at = (t: string) => `/api/mesh${q({ campaignId: h.ids.campaignId, at: t })}`;
    const before = await check(h, 'getMesh', at('2027-01-09T16:30:00Z'));
    expect(before.sources).toHaveLength(3);
    expect(before.targets).toHaveLength(1);
    expect(before.cells).toHaveLength(3);
    expect(before.cells.every((c: { state: string }) => c.state === 'unchanged')).toBe(true);

    const state = async (t: string) =>
      Object.fromEntries(((await h.get(at(t))).body.cells as { sourceId: string; state: string }[]).map((c) => [c.sourceId.split(':').pop(), c.state]));
    expect((await state('2027-01-09T17:04:45Z'))['metro-a']).toBe('degraded');
    const after = await state('2027-01-09T17:30:00Z');
    expect(after['metro-a']).toBe('path_shifted');
    expect(after['metro-c']).toBe('path_shifted');
    expect((await state('2027-01-09T17:41:00Z'))['metro-c']).toBe('unreachable');

    // onRegionAsn: the region ASN is absent before the flip, present after, unknown when unreached.
    const onRegion = async (t: string) =>
      Object.fromEntries(((await h.get(at(t))).body.cells as { sourceId: string; onRegionAsn: boolean | null }[]).map((c) => [c.sourceId.split(':').pop(), c.onRegionAsn]));
    expect(Object.values(await onRegion('2027-01-09T16:30:00Z'))).toEqual([false, false, false]);
    expect(await onRegion('2027-01-09T17:30:00Z')).toMatchObject({ 'metro-a': true, 'metro-c': true });
    expect((await onRegion('2027-01-09T17:41:00Z'))['metro-c']).toBeNull();
    // No sample in the lookback: null.
    expect(Object.values(await onRegion('2027-01-01T00:00:00Z'))).toEqual([null, null, null]);

    // A learning target shows learning; a bad campaign answers 404; a bad instant 400.
    await h.ctx.repos.targets.setState(h.ids.targetId, 'learning', NOW);
    expect(Object.values(await state('2027-01-09T17:30:00Z'))).toEqual(['learning', 'learning', 'learning']);
    expect((await h.get(`/api/mesh${q({ campaignId: 'nope' })}`)).status).toBe(404);
    const bad = await h.get(`/api/mesh${q({ campaignId: h.ids.campaignId, at: 'yesterday' })}`);
    expect(bad.status).toBe(400);
    conforms(spec('getMesh'), 400, bad.body);
    expect((await h.get('/api/mesh')).status).toBe(400);
  });

  it('region timeline: BGP lane, source lanes, events, resolutions and caps', async () => {
    const h = await harness();
    const path = (o: Record<string, string>) => `/api/regions/${encodeURIComponent(h.ids.regionId)}/timeline${q(o)}`;
    const raw = await check(h, 'getRegionTimeline', path({ from: '2027-01-09T16:00:00Z', to: '2027-01-09T20:00:00Z' }));
    expect(raw.resolution).toBe('raw');
    expect(raw.window).toEqual({ start: '2027-01-09T17:00:00Z', end: '2027-01-09T19:00:00Z' });
    expect(raw.sourceLanes).toHaveLength(3);
    expect(raw.bgpLane.states.length).toBeGreaterThan(0);
    expect(raw.bgpLane.updateBuckets.length).toBeGreaterThan(0);
    expect(raw.events.map((e: { type: string }) => e.type)).toContain('ORIGIN_CHANGE');
    expect(raw.truncated).toBe(false);
    const laneA = raw.sourceLanes.find((l: { sourceId: string }) => l.sourceId.endsWith('metro-a'));
    expect(new Set(laneA.points.map((p: { asHash: string }) => p.asHash)).size).toBe(2);
    // Gap between the last hourly baseline sample and the first window sample is not a gap.
    expect(laneA.gaps).toEqual([]);

    const hourly = (await h.get(path({ from: '2027-01-09T16:00:00Z', to: '2027-01-09T20:00:00Z', resolution: '1h' }))).body;
    expect(hourly.resolution).toBe('1h');
    const hourlyA = hourly.sourceLanes.find((l: { sourceId: string }) => l.sourceId.endsWith('metro-a'));
    expect(hourlyA.points.length).toBeLessThan(laneA.points.length);
    expect(hourlyA.points.length).toBeLessThanOrEqual(5);
    // The worst sample represents its bucket: the lossy one in the 17:00 hour.
    expect(Math.max(...hourlyA.points.map((p: { lossPct: number | null }) => p.lossPct ?? 0))).toBeGreaterThan(30);

    const tooLong = await h.get(path({ from: '2027-01-01T00:00:00Z', to: '2027-01-09T20:00:00Z' }));
    expect(tooLong.status).toBe(400);
    expect(tooLong.body.error.code).toBe('range_too_large');
    conforms(spec('getRegionTimeline'), 400, tooLong.body);
    expect((await h.get(path({ from: '2027-01-09T20:00:00Z', to: '2027-01-09T16:00:00Z' }))).status).toBe(400);
    expect((await h.get(path({ from: '2027-01-09T16:00:00Z' }))).status).toBe(400);
    expect((await h.get(`/api/regions/nope/timeline${q({ from: '2027-01-09T16:00:00Z', to: '2027-01-09T20:00:00Z' })}`)).status).toBe(404);
  });

  it('serves ranges over 30 days at hourly resolution', async () => {
    const h = await harness();
    await h.ctx.repos.settings.set('api.max_range_hours', 2000, 'test', NOW);
    const res = await h.get(
      `/api/regions/${encodeURIComponent(h.ids.regionId)}/timeline${q({ from: '2026-12-01T00:00:00Z', to: '2027-01-10T00:00:00Z', resolution: 'raw' })}`,
    );
    expect(res.status).toBe(200);
    expect(res.body.resolution).toBe('1h');
    for (const lane of res.body.sourceLanes) {
      const hours = lane.points.map((p: { t: string }) => p.t.slice(0, 13));
      expect(new Set(hours).size).toBe(hours.length);
    }
  });

  it('sample path detail', async () => {
    const h = await harness();
    const id = h.ids.sampleIds.get('A@2027-01-09T17:04:00Z')!;
    const body = await check(h, 'getSamplePath', `/api/samples/${id}/path`);
    expect(body.sample.id).toBe(id);
    expect(body.path.hops.length).toBeGreaterThan(0);
    expect((await h.get('/api/samples/999999/path')).status).toBe(404);
    expect((await h.get('/api/samples/abc/path')).status).toBe(404);
  });

  it('before-and-after path pair for an event', async () => {
    const h = await harness();
    const shift = h.ids.eventIds.find((id) => id.endsWith('as_path_shift'))!;
    const body = await check(h, 'getEventPaths', `/api/events/${shift}/paths`);
    expect(body.before).not.toBeNull();
    expect(body.after).not.toBeNull();
    expect(body.diff.addedAsns.length + body.diff.removedAsns.length).toBeGreaterThan(0);
    expect(body.diff.blocksAfter.flatMap((b: { ttls: number[] }) => b.ttls).length).toBeLessThanOrEqual(body.after.hops.length);
    const bgp = h.ids.eventIds.find((id) => id.endsWith('origin_change'))!;
    const none = (await h.get(`/api/events/${bgp}/paths`)).body;
    expect(none).toMatchObject({ before: null, after: null, diff: { blocksBefore: [], addedAsns: [] } });
    expect((await h.get('/api/events/nope/paths')).status).toBe(404);
  });

  it('AS_PATH Sankey for a prefix', async () => {
    const h = await harness();
    const prefix = scenario.watchedPrefixes[0]!.prefix;
    const body = await check(h, 'getAsPaths', `/api/bgp/as-paths${q({ prefix, from: '2027-01-09T16:00:00Z', to: '2027-01-09T18:00:00Z' })}`);
    expect(body.nodes.length).toBeGreaterThan(1);
    expect(body.links.length).toBeGreaterThan(0);
    const ids = new Set(body.nodes.map((n: { id: string }) => n.id));
    for (const l of body.links) expect(ids.has(l.source) && ids.has(l.target)).toBe(true);
    expect((await h.get(`/api/bgp/as-paths${q({ prefix: 'not-a-prefix', from: '2027-01-09T16:00:00Z', to: '2027-01-09T18:00:00Z' })}`)).status).toBe(400);
  });

  it('incidents list, paginated and filtered', async () => {
    const h = await harness();
    const all = await check(h, 'listIncidents', '/api/incidents');
    expect(all.items.map((i: { id: string }) => i.id)).toEqual(['inc-2', 'inc-1']);
    const p1 = (await h.get(`/api/incidents${q({ limit: '1' })}`)).body;
    expect(p1.items).toHaveLength(1);
    expect(p1.nextCursor).not.toBeNull();
    const p2 = (await h.get(`/api/incidents${q({ limit: '1', cursor: p1.nextCursor })}`)).body;
    expect(p2.items.map((i: { id: string }) => i.id)).toEqual(['inc-1']);
    expect(p2.nextCursor).toBeNull();
    expect((await h.get(`/api/incidents${q({ status: 'open' })}`)).body.items).toEqual([]);
    expect((await h.get(`/api/incidents${q({ regionId: h.ids.regionId, from: '2027-01-09T17:30:00Z' })}`)).body.items).toHaveLength(1);
    expect((await h.get(`/api/incidents${q({ cursor: 'garbage' })}`)).status).toBe(400);
    expect((await h.get(`/api/incidents${q({ limit: '0' })}`)).status).toBe(400);
    // The page size is capped by api.max_page_size.
    await h.ctx.repos.settings.set('api.max_page_size', 1, 'test', NOW);
    expect((await h.get(`/api/incidents${q({ limit: '500' })}`)).body.items).toHaveLength(1);
  });

  it('incident with its events', async () => {
    const h = await harness();
    const body = await check(h, 'getIncident', '/api/incidents/inc-1');
    expect(body.incident.status).toBe('closed');
    expect(body.events.length).toBe(Object.values(expectedIncidents[0]!.summary.eventCounts).reduce((a, b) => a + b!, 0));
    expect((await h.get('/api/incidents/nope')).status).toBe(404);
  });

  it('post-window report data', async () => {
    const h = await harness();
    const body = await check(h, 'getRegionReport', `/api/regions/${encodeURIComponent(h.ids.regionId)}/report`);
    expect(body.prefixes).toEqual([{ prefix: scenario.watchedPrefixes[0]!.prefix, flipAt: '2027-01-09T17:03:00Z', fullVisibilityAt: expect.any(String) }]);
    expect(body.impactedSources.map((s: { sourceId: string }) => s.sourceId.split(':').pop()).sort()).toEqual(['metro-a', 'metro-b', 'metro-c']);
    const c = body.impactedSources.find((s: { sourceId: string }) => s.sourceId.endsWith('metro-c'));
    expect(c.eventTypes.sort()).toEqual(['AS_PATH_SHIFT', 'UNREACHABLE']);
    expect(c.peakLossPct).toBe(100);
    expect(body.incidents.map((i: { id: string }) => i.id)).toEqual(['inc-1', 'inc-2']);
    expect(body.complete).toBe(true);

    const during = await harness('2027-01-09T18:00:00Z');
    expect((await during.get(`/api/regions/${encodeURIComponent(during.ids.regionId)}/report`)).body.complete).toBe(false);
    expect((await h.get('/api/regions/nope/report')).status).toBe(404);
  });

  it('post-window report draft', async () => {
    const h = await harness();
    const path = `/api/regions/${encodeURIComponent(h.ids.regionId)}/report/draft`;
    expect((await h.get('/api/regions/nope/report/draft')).status).toBe(404);
    const missing = await check(h, 'getRegionReportDraft', path, 404);
    expect(missing.error.message).toMatch(/no report draft/);

    const region = (await h.ctx.repos.regions.get(h.ids.regionId))!;
    const draft = { ...examples.exampleReportDraft, regionId: region.id, campaignId: region.campaignId, windowEnd: region.windowEnd };
    // A draft of another window is not this window's draft.
    await h.ctx.raw.put(reportDraftKey(region.id, '2026-01-01T00:00:00Z'), JSON.stringify({ ...draft, windowEnd: '2026-01-01T00:00:00Z' }));
    expect((await h.get(path)).status).toBe(404);
    await h.ctx.raw.put(reportDraftKey(region.id, region.windowEnd), JSON.stringify(draft));
    // A viewer reads it.
    expect(await check(h, 'getRegionReportDraft', path)).toEqual({ draft });
  });

  it('ASN directory', async () => {
    const h = await harness();
    const body = await check(h, 'listAsns', `/api/asns${q({ campaignId: h.ids.campaignId, asns: '64500,64511,64496' })}`);
    expect(body.items).toEqual([
      { asn: 64500, name: null, role: 'region' },
      { asn: 64511, name: null, role: 'excluded_source' },
      { asn: 64496, name: null, role: 'other' },
    ]);
    const bad = await h.get(`/api/asns${q({ campaignId: h.ids.campaignId, asns: 'x' })}`);
    expect(bad.status).toBe(400);
    conforms(spec('listAsns'), 400, bad.body);
  });

  it('campaign ASN announcements', async () => {
    const h = await harness();
    const url = `/api/asn-announcements${q({ campaignId: h.ids.campaignId })}`;
    const empty = await check(h, 'getAsnAnnouncements', url);
    expect(empty.announcingCount).toBe(0);
    expect(empty.latestFirstSeenAt).toBeNull();
    expect(empty.items).toHaveLength(3);
    expect(empty.items.every((i: { status: string; prefixes: unknown[] }) => i.status === 'not_seen' && i.prefixes.length === 0)).toBe(true);
    // Sorted by window start when none is seen.
    const starts = empty.items.map((i: { window: { start: string } }) => i.window.start);
    expect(starts).toEqual([...starts].sort());

    const regions = await h.ctx.repos.regions.listByCampaign(h.ids.campaignId);
    const [a, b, c] = [regions[0]!, regions[1]!, regions[2]!];
    const rec = (prefix: string, at: string, seen: { asn: number; peerShare: number | null }[]) => h.ctx.repos.asnSightings.recordPoll({ prefix, regionId: a.id, polledAt: at, seen });
    await rec('192.0.2.0/24', '2027-01-09T17:01:00Z', [{ asn: a.asn, peerShare: 0.5 }]);
    await rec('198.51.100.0/24', '2027-01-09T17:02:00Z', [{ asn: a.asn, peerShare: null }, { asn: b.asn, peerShare: null }]);
    await rec('198.51.100.0/24', '2027-01-09T17:03:00Z', [{ asn: a.asn, peerShare: null }]);
    await rec('203.0.113.0/24', '2027-01-09T17:04:00Z', [{ asn: 64999, peerShare: 1 }]); // not a region ASN
    const watch = (prefix: string, active: boolean) =>
      h.ctx.repos.watchedPrefixes.upsert({ campaignId: h.ids.campaignId, prefix, parentRange: prefix, regionId: a.id, origin: 'discovered', firstSeenAt: NOW, lastSeenAt: NOW, active });
    await watch('192.0.2.0/24', true);
    await watch('198.51.100.0/24', true);
    // Seen by c, still open, but its prefix left the watch list: not announced.
    await h.ctx.repos.asnSightings.recordPoll({ prefix: '192.0.2.128/25', regionId: c.id, polledAt: '2027-01-09T17:05:00Z', seen: [{ asn: c.asn, peerShare: 1 }] });
    await watch('192.0.2.128/25', false);
    h.db.reset();
    const body = await check(h, 'getAsnAnnouncements', url);
    expect(h.db.count).toBeLessThanOrEqual(5);
    expect(body.announcingCount).toBe(1);
    expect(body.latestFirstSeenAt).toBe('2027-01-09T17:02:00.000Z');
    expect(body.items.map((i: { asn: number; status: string }) => [i.asn, i.status]).slice(0, 2)).toEqual([
      [a.asn, 'announcing'],
      [b.asn, 'withdrawn'],
    ]);
    expect(body.items[0]).toMatchObject({ regionId: a.id, regionName: a.name, firstSeenAt: '2027-01-09T17:01:00.000Z', lastSeenAt: '2027-01-09T17:03:00.000Z' });
    expect(body.items[0].prefixes.map((p: { prefix: string; asOrigin: boolean }) => [p.prefix, p.asOrigin])).toEqual([
      ['198.51.100.0/24', false],
      ['192.0.2.0/24', true],
    ]);
    expect(body.items[1].prefixes[0]).toMatchObject({ prefix: '198.51.100.0/24', goneAt: '2027-01-09T17:03:00.000Z', watched: true });
    const cItem = body.items.find((i: { asn: number }) => i.asn === c.asn);
    expect(cItem).toMatchObject({ status: 'withdrawn', prefixes: [{ prefix: '192.0.2.128/25', goneAt: null, watched: false }] });

    const missing = await h.get(`/api/asn-announcements${q({ campaignId: 'nope' })}`);
    expect(missing.status).toBe(404);
    conforms(spec('getAsnAnnouncements'), 404, missing.body);
    expect((await h.get('/api/asn-announcements')).status).toBe(400);
  });

  it('covered every read route', () => {
    expect([...covered].sort()).toEqual(READ_ROUTES.map((r) => r.operationId).sort());
  });
});

describe('Access check', () => {
  it('refuses requests without a valid token on every read route', async () => {
    const h = await harness();
    for (const r of READ_ROUTES) {
      const path = r.path.replace(/\{(\w+)\}/g, (_, n: string) => (n === 'sampleId' ? '1' : 'x'));
      const res = await h.get(path, null);
      expect(res.status, r.operationId).toBe(401);
      expect(res.body.error.code).toBe('unauthenticated');
    }
  });

  it('checks signature, audience, issuer, expiry and algorithm', async () => {
    const h = await harness();
    const nowMs = Date.parse(NOW);
    const bad = {
      'wrong audience': await signToken(keys, { nowMs, aud: 'other-aud' }),
      'wrong issuer': await signToken(keys, { nowMs, iss: 'https://evil.example.net' }),
      expired: await signToken(keys, { nowMs, expiresIn: -120 }),
      'other key, same kid': await signToken(otherKeys, { nowMs }),
      'unknown kid': await signToken(keys, { nowMs, kid: 'kid-unknown' }),
      'no user': await signToken(keys, { nowMs, email: null }),
      'not a jwt': 'abc.def',
      'alg none': (await signToken(keys, { nowMs })).replace(/^[^.]+/, btoa(JSON.stringify({ alg: 'none', kid: 'kid-1' })).replace(/=+$/, '')),
    };
    for (const [label, token] of Object.entries(bad)) {
      const res = await h.get('/api/me', token);
      expect(res.status, label).toBe(401);
    }
    expect((await h.get('/api/me', await signToken(keys, { nowMs, aud: ['x', AUD] }))).status).toBe(200);
    expect((await h.get('/api/me', await signToken(keys, { nowMs, email: null, commonName: 'svc.example' }))).body).toEqual({
      user: 'svc.example',
      role: 'viewer',
    });
  });

  it('caches the signing keys and fetches from the team domain', async () => {
    const h = await harness();
    for (let i = 0; i < 3; i++) expect((await h.get('/api/me')).status).toBe(200);
    expect(h.verifier.fetches).toEqual([`https://${TEAM_DOMAIN}/cdn-cgi/access/certs`]);
  });

  it('refuses everything when Access is not configured', async () => {
    const h = await harness();
    const ctx = { ...h.ctx, config: { ...h.ctx.config, accessAud: '' } };
    expect((await call(h.api, ctx, 'GET', '/api/me', { token: h.viewer })).status).toBe(401);
  });

  it('decides the admin role from access.admin_emails, case-insensitively, and denies when absent', async () => {
    const h = await harness();
    const upper = await signToken(keys, { email: ADMIN.toUpperCase(), nowMs: Date.parse(NOW) });
    expect((await h.get('/api/me', upper)).body.role).toBe('admin');
    await h.ctx.repos.settings.set(ADMIN_EMAILS_KEY, 'not-a-list', 'test', NOW);
    expect((await h.get('/api/me', h.admin)).body.role).toBe('viewer');
  });

  it('opens read routes to anonymous viewers when access.public_read is true', async () => {
    const h = await harness();
    await h.ctx.repos.settings.set(PUBLIC_READ_KEY, true, 'test', NOW);
    expect((await h.get('/api/me', null)).body).toEqual({ user: 'anonymous', role: 'viewer' });
    expect((await h.get('/api/me', 'garbage')).body).toEqual({ user: 'anonymous', role: 'viewer' });
    expect((await h.get('/api/me', h.admin)).body).toEqual({ user: ADMIN, role: 'admin' });
    expect((await h.get(`/api/incidents`, null)).status).toBe(200);
  });

  it('accepts the CF_Authorization cookie on read routes only', async () => {
    const h = await harness();
    await h.ctx.repos.settings.set(PUBLIC_READ_KEY, true, 'test', NOW);
    const cookie = `theme=dark; CF_Authorization=${h.admin}; other=1`;
    expect((await call(h.api, h.ctx, 'GET', '/api/me', { cookie })).body).toEqual({ user: ADMIN, role: 'admin' });
    // A bad cookie on a public site is an anonymous reader.
    expect((await call(h.api, h.ctx, 'GET', '/api/me', { cookie: 'CF_Authorization=garbage' })).body).toEqual({ user: 'anonymous', role: 'viewer' });
    // The header wins over the cookie.
    expect((await call(h.api, h.ctx, 'GET', '/api/me', { token: h.viewer, cookie })).body).toEqual({ user: VIEWER, role: 'viewer' });
    // Without public read, the cookie alone also signs a reader in.
    await h.ctx.repos.settings.set(PUBLIC_READ_KEY, false, 'test', NOW);
    expect((await call(h.api, h.ctx, 'GET', '/api/me', { cookie })).status).toBe(200);
    expect((await call(h.api, h.ctx, 'GET', '/api/me', { cookie: 'CF_Authorization=' })).status).toBe(401);
  });

  it('shows report drafts to anonymous readers only once approved', async () => {
    const h = await harness();
    await h.ctx.repos.settings.set(PUBLIC_READ_KEY, true, 'test', NOW);
    const region = (await h.ctx.repos.regions.get(h.ids.regionId))!;
    const path = `/api/regions/${encodeURIComponent(region.id)}/report/draft`;
    const draft = { ...examples.exampleReportDraft, regionId: region.id, campaignId: region.campaignId, windowEnd: region.windowEnd };
    await h.ctx.raw.put(reportDraftKey(region.id, region.windowEnd), JSON.stringify(draft));
    expect((await h.get(path, null)).status).toBe(404);
    expect((await h.get(path, h.viewer)).status).toBe(200);
    const approved = { ...draft, status: 'approved', approvedBy: ADMIN, approvedAt: NOW };
    await h.ctx.raw.put(reportDraftKey(region.id, region.windowEnd), JSON.stringify(approved));
    const anon = await h.get(path, null);
    expect(anon.body).toEqual({ draft: { ...approved, approvedBy: 'admin' } });
    expect(JSON.stringify(anon.body)).not.toContain(ADMIN);
    expect((await h.get(path, h.viewer)).body).toEqual({ draft: approved });
  });

  it('hides campaign notes from anonymous readers', async () => {
    const h = await harness();
    await h.ctx.repos.settings.set(PUBLIC_READ_KEY, true, 'test', NOW);
    const campaign = (await h.ctx.repos.campaigns.get(h.ids.campaignId))!;
    await h.ctx.repos.campaigns.upsert({ ...campaign, notes: ['internal: inferred, confirm'] });
    const detail = `/api/campaigns/${encodeURIComponent(campaign.id)}`;
    expect((await h.get('/api/campaigns', null)).body.items.every((c: { notes: string[] }) => c.notes.length === 0)).toBe(true);
    expect((await h.get(detail, null)).body.campaign.notes).toEqual([]);
    expect((await h.get(detail, h.viewer)).body.campaign.notes).toEqual(['internal: inferred, confirm']);
  });

  it('hides admin notes and override reasons from anonymous readers of the mesh', async () => {
    const h = await harness();
    await h.ctx.repos.settings.set(PUBLIC_READ_KEY, true, 'test', NOW);
    const t = (await h.ctx.repos.targets.list({ campaignId: h.ids.campaignId })).items[0]!;
    await h.ctx.repos.targets.update(t.id, { notes: 'internal note', overrideReason: 'vendor ticket 123' });
    const path = `/api/mesh${q({ campaignId: h.ids.campaignId, at: '2027-01-09T17:30:00Z' })}`;
    const anon = (await h.get(path, null)).body;
    expect(anon.targets.every((x: { notes: unknown; overrideReason: unknown }) => x.notes === null && x.overrideReason === null)).toBe(true);
    const signedIn = (await h.get(path, h.admin)).body;
    expect(signedIn.targets.find((x: { id: string }) => x.id === t.id)).toMatchObject({ notes: 'internal note', overrideReason: 'vendor ticket 123' });
  });

  it('leaves a malformed percent escape unmatched (the runtime answers 404) instead of throwing', async () => {
    const h = await harness();
    // Status 0: the module declined the request, so the runtime's 404 applies.
    expect((await h.get('/api/incidents/%E0%A4%A', h.admin)).status).toBe(0);
  });
});

describe('report draft storage faults', () => {
  it('answers 500 and logs when the stored draft is not JSON or not a ReportDraft', async () => {
    const h = await harness();
    const log = captureLogger();
    const ctx = { ...h.ctx, log };
    const region = (await h.ctx.repos.regions.get(h.ids.regionId))!;
    const key = reportDraftKey(region.id, region.windowEnd);
    const path = `/api/regions/${encodeURIComponent(region.id)}/report/draft`;
    for (const body of ['{not json', JSON.stringify({ ...examples.exampleReportDraft, status: 'published' })]) {
      await h.ctx.raw.put(key, body);
      const res = await call(h.api, ctx, 'GET', path, { token: h.viewer });
      expect(res.status).toBe(500);
      expect(res.body.error.code).toBe('internal');
    }
    expect(log.entries.filter((e) => e.level === 'error' && e.message === 'stored report draft is invalid')).toHaveLength(2);
  });
});

describe('D1 query budget', () => {
  it('timeline and mesh stay far below the per-invocation limit', async () => {
    const h = await harness();
    await h.get(`/api/regions/${encodeURIComponent(h.ids.regionId)}/timeline${q({ from: '2027-01-08T00:00:00Z', to: '2027-01-10T00:00:00Z' })}`);
    const timeline = h.db.count;
    h.db.reset();
    await h.get(`/api/mesh${q({ campaignId: h.ids.campaignId, at: '2027-01-09T17:30:00Z' })}`);
    const mesh = h.db.count;
    h.db.reset();
    await h.get(`/api/regions/${encodeURIComponent(h.ids.regionId)}/report`);
    const reportCount = h.db.count;
    expect(timeline).toBeLessThanOrEqual(1 + 1 + CAPS.timelineSamplePages + CAPS.timelineStatePages + 2 + CAPS.eventPages + 1);
    expect(mesh).toBeLessThanOrEqual(10 + 2 * CAPS.eventPages);
    expect(reportCount).toBeLessThanOrEqual(3 + CAPS.reportStatePages + CAPS.reportIncidentPages);
  });

  it('stops at the sample page cap and reports truncation', async () => {
    const h = await harness();
    const real = h.ctx.repos.samples.listForRegion.bind(h.ctx.repos.samples);
    let calls = 0;
    h.ctx.repos.samples.listForRegion = async (regionId, range, page) => {
      calls += 1;
      const p = await real(regionId, range, { ...page, limit: 2 });
      return p;
    };
    const res = await h.get(`/api/regions/${encodeURIComponent(h.ids.regionId)}/timeline${q({ from: '2027-01-08T00:00:00Z', to: '2027-01-10T00:00:00Z' })}`);
    expect(calls).toBe(CAPS.timelineSamplePages);
    expect(res.body.truncated).toBe(true);
  });
});

describe('ASN directory', () => {
  beforeEach(() => resetNameQuotaMarker());
  const path = (h: Harness, asns: string) => `/api/asns${q({ campaignId: h.ids.campaignId, asns })}`;

  /** A name lookup that answers from a cache map, spends the budget on misses, and records calls. */
  function fakeNames(o: { cached?: Record<number, string>; network?: (asn: number) => string | null; fail?: Set<number> } = {}) {
    const calls: { asn: number; budget: unknown }[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    let networkLookups = 0;
    const lookup: AsnNameLookup = {
      async name(asn, options) {
        calls.push({ asn, budget: options?.budget });
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          await new Promise((r) => setTimeout(r, 1));
          if (o.fail?.has(asn)) throw new LookupFailedError('upstream 503');
          if (o.cached?.[asn] !== undefined) return o.cached[asn]!;
          const budget = options?.budget;
          if (budget) {
            if (budget.remaining <= 0) throw new LookupFailedError('budget spent');
            budget.remaining -= 1;
          }
          networkLookups += 1;
          return o.network ? o.network(asn) : `AS${asn}-NAME`;
        } finally {
          inFlight -= 1;
        }
      },
    };
    return { lookup, calls, stats: () => ({ maxInFlight, networkLookups }) };
  }

  const withNames = (h: Harness, lookup: AsnNameLookup | null) => {
    h.ctx.providers = { ...h.ctx.providers, asnNames: lookup };
  };

  it('assigns roles from seed and D1 data, first match wins', async () => {
    const h = await harness();
    const campaign = (await h.ctx.repos.campaigns.get(h.ids.campaignId))!;
    // 64505 is a region ASN and also excluded; 64511 is excluded and also a probe network.
    await h.ctx.repos.campaigns.upsert({ ...campaign, excludedSourceAsns: [64511, 64505] });
    const sources = await h.ctx.repos.sources.list(h.ids.campaignId);
    expect(sources.length).toBeGreaterThanOrEqual(3);
    await h.ctx.repos.sources.upsert({ ...sources[0]!, asn: 64501 });
    await h.ctx.repos.sources.upsert({ ...sources[1]!, asn: 64511 });
    await h.ctx.repos.sources.upsert({ ...sources[2]!, asn: 64509 });
    const res = await h.get(path(h, '64505,64509,64511,64501,64496,64500'));
    expect(res.status).toBe(200);
    expect(res.body.items.map((i: { asn: number; role: string }) => [i.asn, i.role])).toEqual([
      [64505, 'region'],
      [64509, 'region'],
      [64511, 'excluded_source'],
      [64501, 'probe_network'],
      [64496, 'other'],
      [64500, 'region'],
    ]);
  });

  it('answers in request order, one item per distinct ASN', async () => {
    const h = await harness();
    const res = await h.get(path(h, '64496,64500,64496,0,64500,4294967295'));
    expect(res.body.items.map((i: { asn: number }) => i.asn)).toEqual([64496, 64500, 0, 4294967295]);
  });

  it('accepts 100 ASNs and refuses more, and refuses malformed input', async () => {
    const h = await harness();
    const hundred = Array.from({ length: 100 }, (_, i) => String(64000 + i)).join(',');
    const ok = await h.get(path(h, hundred));
    expect(ok.status).toBe(200);
    expect(ok.body.items).toHaveLength(100);
    const tooMany = Array.from({ length: 101 }, (_, i) => String(64000 + i)).join(',');
    for (const asns of [tooMany, '', 'abc', '64500,', ',64500', '64500,,64501', '-1', '1.5', '64500;64501', '4294967296', '9999999999']) {
      const res = await h.get(path(h, asns));
      expect(res.status, asns).toBe(400);
      expect(res.body.error.code).toBe('bad_request');
    }
    expect((await h.get(`/api/asns${q({ asns: '64500' })}`)).status).toBe(400);
    expect((await h.get(`/api/asns${q({ campaignId: 'nope', asns: '64500' })}`)).status).toBe(400);
  });

  it('answers null names when no name lookup is configured', async () => {
    const h = await harness();
    withNames(h, null);
    const res = await h.get(path(h, '64500,64496'));
    expect(res.body.items.map((i: { name: unknown }) => i.name)).toEqual([null, null]);
  });

  it('answers null for names the lookup fails on, and keeps the others', async () => {
    const h = await harness();
    const f = fakeNames({ fail: new Set([64496]), network: (asn) => (asn === 64502 ? null : `AS${asn}-NAME`) });
    withNames(h, f.lookup);
    const res = await h.get(path(h, '64500,64496,64502'));
    expect(res.status).toBe(200);
    expect(res.body.items.map((i: { name: unknown }) => i.name)).toEqual(['AS64500-NAME', null, null]);

    // An unexpected error is logged, not a 500.
    withNames(h, { name: async () => Promise.reject(new Error('boom')) });
    const broken = await h.get(path(h, '64500'));
    expect(broken.status).toBe(200);
    expect(broken.body.items[0].name).toBeNull();
  });

  it('shares one small budget per request, bounds concurrency, and lets cached names through', async () => {
    const h = await harness();
    const cached = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [65000 + i, `CACHED-${i}`]));
    const f = fakeNames({ cached });
    withNames(h, f.lookup);
    // 10 cached first, then 90 that need the network.
    const asns = [...Array.from({ length: 10 }, (_, i) => 65000 + i), ...Array.from({ length: 90 }, (_, i) => 64000 + i)];
    const res = await h.get(path(h, asns.join(',')));
    expect(res.status).toBe(200);
    const names = res.body.items.map((i: { name: string | null }) => i.name);
    expect(names.slice(0, 10)).toEqual(Array.from({ length: 10 }, (_, i) => `CACHED-${i}`));
    expect(names.filter((n: string | null) => n !== null && n.endsWith('-NAME'))).toHaveLength(ASN_NAMES.networkLookups);
    expect(f.stats().networkLookups).toBe(ASN_NAMES.networkLookups);
    expect(f.stats().maxInFlight).toBeLessThanOrEqual(ASN_NAMES.concurrency);
    expect(f.stats().maxInFlight).toBeGreaterThan(1);
    // A cache-only pass first (budget 0), then one shared budget for the misses.
    const budgets = new Set(f.calls.map((c) => c.budget));
    expect(budgets.size).toBe(2);

    // A new request gets a fresh budget.
    const again = await h.get(path(h, '63000'));
    expect(again.body.items[0].name).toBe('AS63000-NAME');
  });

  it('uses a bounded number of queries, and takes no quota when every name is cached', async () => {
    const h = await harness();
    withNames(h, fakeNames().lookup);
    await h.get(path(h, '64500,64496'));
    expect(h.db.count).toBeLessThanOrEqual(6);
    h.db.reset();
    withNames(h, fakeNames({ cached: { 64500: 'A', 64496: 'B' } }).lookup);
    await h.get(path(h, '64500,64496'));
    expect(h.db.count).toBeLessThanOrEqual(5);
  });

  it('shares one 5-minute quota across requests (and isolates), from settings', async () => {
    const h = await harness();
    await h.ctx.repos.settings.set('api.asn_names.lookups_per_5min', 30, 'test', NOW);
    const f = fakeNames();
    withNames(h, f.lookup);
    const named = (body: { items: { name: string | null }[] }) => body.items.filter((i) => i.name !== null).length;
    const batch = (from: number) => Array.from({ length: 40 }, (_, i) => from + i).join(',');
    // A second module instance stands in for another isolate: the count lives in D1.
    const other = createApiModule({ verifier: h.verifier });
    expect(named((await h.get(path(h, batch(10000)))).body)).toBe(ASN_NAMES.networkLookups);
    expect(named((await call(other, h.ctx, 'GET', path(h, batch(20000)), { token: h.viewer })).body)).toBe(30 - ASN_NAMES.networkLookups);
    expect(named((await h.get(path(h, batch(30000)))).body)).toBe(0);
    expect(f.stats().networkLookups).toBe(30);
    // Once this isolate has seen the window spent, misses skip D1 until it rolls.
    h.db.reset();
    await h.get(path(h, batch(35000)));
    expect(h.db.count).toBeLessThanOrEqual(5);
    // Names already fetched still answer from the cache while the quota is spent.
    const cachedNames = fakeNames({ cached: { 10000: 'KNOWN' } });
    withNames(h, cachedNames.lookup);
    expect((await h.get(path(h, '10000'))).body.items[0].name).toBe('KNOWN');
    // The next clock-aligned window refills.
    withNames(h, f.lookup);
    (h.ctx.clock as ReturnType<typeof fixedClock>).advanceMinutes(5);
    expect(named((await h.get(path(h, batch(40000)))).body)).toBe(ASN_NAMES.networkLookups);
  });

  it('answers null names (not 500) when the quota cannot be read', async () => {
    const h = await harness();
    withNames(h, fakeNames().lookup);
    const log = captureLogger();
    h.ctx.log = log;
    h.ctx.repos = { ...h.ctx.repos, lookupQuotas: { take: () => Promise.reject(new Error('d1 down')) } };
    const res = await h.get(path(h, '64500,64496'));
    expect(res.status).toBe(200);
    expect(res.body.items.map((i: { name: unknown }) => i.name)).toEqual([null, null]);
    expect(log.entries.some((e) => e.message === 'asn name quota unavailable')).toBe(true);
  });

  it('is behind the same Access check as the other read routes', async () => {
    const h = await harness();
    expect((await h.get(path(h, '64500'), null)).status).toBe(401);
    expect((await h.get(path(h, '64500'), 'garbage')).status).toBe(401);
    expect((await h.get(path(h, '64500'), h.admin)).status).toBe(200);
    await h.ctx.repos.settings.set(PUBLIC_READ_KEY, true, 'test', NOW);
    expect((await h.get(path(h, '64500'), null)).status).toBe(200);
  });
});
