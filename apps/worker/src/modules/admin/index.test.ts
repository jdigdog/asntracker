import { readFileSync } from 'node:fs';
import { MODULE_NAMES, ReportDraft, examples, parseMessage, reportDraftKey, type IncidentSummary, type SampleInput, type ModuleContext, type ResourceDefinition, type RouteSpec } from '@routemon/contracts';
import { WINDOW_SCENARIO, loadJson } from '@routemon/contracts/fixtures';
import { FakeBus, captureLogger, createTestContext, createTestDb, fixedClock, type TestDatabase } from '@routemon/contracts/testing';
import { createRepositories, createSettingsReader, loadSeed } from '@routemon/storage';
import { beforeAll, describe, expect, it } from 'vitest';
import { ADMIN_EMAILS_KEY } from './access';
import { IMPORT_MAX_ROWS } from './config';
import { ADMIN_ROUTES, createAdminModule, module } from './index';
import { DOH_URL_KEY, ResolveError, cidrContains, dohResolver } from './net';
import type { AdminResource } from './resources';
import { TARGETS_DEFINITION, requestTime } from './targets';
import {
  ADMIN,
  AUD,
  TEAM_DOMAIN,
  VIEWER,
  call,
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

/** Documentation addresses only. */
const DNS: Record<string, string[]> = {
  'target-a.example.net': ['192.0.2.10'],
  'new.example.net': ['192.0.2.20'],
  'other.example.net': ['192.0.2.30'],
  'outside.example.net': ['198.51.100.5'],
  'mixed.example.net': ['192.0.2.40', '203.0.113.9'],
  'nx.example.net': [],
};
const resolve = async (host: string) => {
  if (host === 'broken.example.net') throw new ResolveError('lookup failed: timeout');
  return DNS[host] ?? [];
};

/** A throwaway resource: one definition and a table, no route code. */
const WIDGETS: ResourceDefinition = {
  name: 'widgets',
  title: 'Widgets',
  table: 'widgets',
  primaryKey: 'id',
  idStrategy: 'uuid',
  fields: [
    { name: 'name', column: 'name', type: 'string', label: 'Name', required: true, readOnly: false, listed: true, filterable: true },
    { name: 'size', column: 'size', type: 'integer', label: 'Size', required: false, readOnly: false, listed: true, filterable: false, default: 1 },
    { name: 'active', column: 'active', type: 'boolean', label: 'Active', required: true, readOnly: false, listed: true, filterable: true, default: true },
    { name: 'kind', column: 'kind', type: 'enum', label: 'Kind', required: true, readOnly: false, listed: true, filterable: true, options: ['a', 'b'] },
    { name: 'meta', column: 'meta', type: 'json', label: 'Meta', required: false, readOnly: false, listed: false, filterable: false },
  ],
  deletePolicy: { kind: 'delete' },
  sort: { field: 'name', direction: 'asc' },
  exportLimit: 1000,
  actions: [],
};
const WIDGETS_TABLE = `CREATE TABLE widgets (id TEXT PRIMARY KEY, name TEXT NOT NULL, size INTEGER, active INTEGER NOT NULL, kind TEXT NOT NULL, meta TEXT)`;

let keys: TestKeys;
beforeAll(async () => {
  keys = await generateKeys('kid-1');
});

interface Harness {
  db: TestDatabase;
  ctx: ModuleContext & { bus: FakeBus };
  ids: SeededIds;
  admin: ReturnType<typeof createAdminModule>;
  clock: ReturnType<typeof fixedClock>;
  tokens: { admin: string; viewer: string };
  req(method: string, path: string, body?: unknown, token?: string | null): ReturnType<typeof call>;
  audits(): number;
}

async function harness(options: { widgets?: boolean; seed?: boolean } = {}): Promise<Harness> {
  const db = createTestDb();
  if (options.widgets) db.exec(WIDGETS_TABLE);
  const repos = createRepositories(db);
  const ids = await seedScenario(repos, scenario, { events: expectedEvents, incidents: expectedIncidents }, loadSeed);
  await repos.targets.setState(ids.targetId, 'active', '2027-01-08T16:00:00Z');
  await repos.settings.set(ADMIN_EMAILS_KEY, [ADMIN], 'test', NOW);
  const clock = fixedClock(NOW);
  const bus = new FakeBus();
  const ctx = createTestContext({
    repos,
    settings: createSettingsReader(repos.settings),
    clock,
    bus,
    config: { environment: 'test', accessTeamDomain: TEAM_DOMAIN, accessAud: AUD },
  }) as unknown as ModuleContext & { bus: FakeBus };
  const extra: AdminResource[] = options.widgets ? [{ definition: WIDGETS }] : [];
  const admin = createAdminModule({ verifier: localVerifier(() => [keys.jwk]), resolve, resources: (d) => [...d, ...extra] });
  const nowMs = Date.parse(NOW);
  const expiresIn = 7 * 24 * 3600;
  const tokens = { admin: await signToken(keys, { email: ADMIN, nowMs, expiresIn }), viewer: await signToken(keys, { email: VIEWER, nowMs, expiresIn }) };
  return {
    db,
    ctx,
    ids,
    admin,
    clock,
    tokens,
    req: (method, path, body, token = tokens.admin) => call(admin, ctx, method, path, { token, ...(body !== undefined ? { body } : {}) }),
    audits: () => Number((db.sqlite.prepare('SELECT COUNT(*) AS n FROM audit_log').get() as { n: number }).n),
  };
}

const spec = (operationId: string): RouteSpec => ADMIN_ROUTES.find((r) => r.operationId === operationId)!;

function conforms(operationId: string, status: number, body: unknown) {
  const r = spec(operationId).responses[status];
  expect(r, `${operationId} documents status ${status}`).toBeDefined();
  const parsed = r!.schema.safeParse(body);
  expect(parsed.success, `${operationId} ${status}: ${parsed.success ? '' : JSON.stringify(parsed.error.issues.slice(0, 3))}`).toBe(true);
}

const enc = encodeURIComponent;

/** Stores a draft for the region's current window, as the ai module does; returns its key. */
async function storeDraft(h: Harness, body?: string): Promise<string> {
  const region = (await h.ctx.repos.regions.get(h.ids.regionId))!;
  const key = reportDraftKey(region.id, region.windowEnd);
  const draft = { ...examples.exampleReportDraft, regionId: region.id, campaignId: region.campaignId, windowEnd: region.windowEnd };
  await h.ctx.raw.put(key, body ?? JSON.stringify(draft), { regionId: region.id, status: 'draft' });
  return key;
}
const approvePath = (h: Harness) => `/api/admin/report-drafts/${enc(h.ids.regionId)}/approve`;

describe('admin module', () => {
  it('registers under its own name', () => {
    expect(module.name).toBe('admin');
    expect(MODULE_NAMES).toContain(module.name);
  });

  it('keeps its copies of the shared kit identical to the api module', () => {
    for (const f of ['access.ts', 'http.ts', 'testing.ts']) {
      const mine = readFileSync(new URL(`./${f}`, import.meta.url), 'utf8');
      const theirs = readFileSync(new URL(`../api/${f}`, import.meta.url), 'utf8');
      expect(mine, f).toBe(theirs);
    }
  });

  it('leaves non-admin paths to other modules', async () => {
    const h = await harness();
    expect((await h.req('GET', '/api/health')).response).toBeNull();
  });
});

describe('contract tests: every admin route against a fixture-seeded D1', () => {
  const covered = new Set<string>();
  const check = async (h: Harness, operationId: string, method: string, path: string, status: number, body?: unknown) => {
    const res = await h.req(method, path, body);
    expect(res.status, `${operationId}: ${JSON.stringify(res.body)}`).toBe(status);
    conforms(operationId, status, res.body);
    covered.add(operationId);
    return res.body;
  };

  it('_modules lists every registered resource and its field schema', async () => {
    const h = await harness({ widgets: true });
    const body = await check(h, 'listAdminModules', 'GET', '/api/admin/_modules', 200);
    expect(body.modules.map((m: { name: string }) => m.name)).toEqual(['targets', 'widgets']);
    expect(body.modules[0].actions).toEqual(['test']);
  });

  it('targets: list, create, get, update, delete', async () => {
    const h = await harness();
    const list = await check(h, 'listTargets', 'GET', '/api/admin/targets', 200);
    expect(list.items.map((t: { id: string }) => t.id)).toEqual([h.ids.targetId]);
    expect((await h.req('GET', `/api/admin/targets?state=retired`)).body.items).toEqual([]);
    expect((await h.req('GET', `/api/admin/targets?regionId=${enc(h.ids.regionId)}&state=active`)).body.items).toHaveLength(1);
    expect((await h.req('GET', `/api/admin/targets?state=bogus`)).status).toBe(400);
    expect((await h.req('GET', `/api/admin/targets?limit=0`)).status).toBe(400);

    const created = await check(h, 'createTarget', 'POST', '/api/admin/targets', 201, { host: 'New.Example.net', regionId: h.ids.regionId, label: 'n' });
    expect(created).toMatchObject({ host: 'new.example.net', state: 'learning', protocol: 'TCP', port: 3478, probeType: 'mtr', baselineEpoch: 0, enabled: true });
    expect(created.campaignId).toBe(h.ids.campaignId);
    const got = await check(h, 'getTarget', 'GET', `/api/admin/targets/${enc(created.id)}`, 200);
    expect(got).toEqual(created);
    const updated = await check(h, 'updateTarget', 'PATCH', `/api/admin/targets/${enc(created.id)}`, 200, { notes: 'hello' });
    expect(updated.notes).toBe('hello');
    const deleted = await check(h, 'deleteTarget', 'DELETE', `/api/admin/targets/${enc(created.id)}`, 200);
    expect(deleted).toEqual({ outcome: 'deleted' });
    expect((await h.req('GET', `/api/admin/targets/${enc(created.id)}`)).status).toBe(404);

    const p1 = (await h.req('GET', '/api/admin/targets?limit=1')).body;
    expect(p1.nextCursor).toBeNull();
    expect((await h.req('GET', '/api/admin/targets?cursor=garbage')).status).toBe(400);
  });

  it('targets: test action enqueues a one-off measurement and reports its result', async () => {
    const h = await harness();
    const accepted = await check(h, 'testTarget', 'POST', `/api/admin/targets/${enc(h.ids.targetId)}/test`, 202);
    const message = h.ctx.bus.sent.at(-1)!;
    expect(parseMessage(message).ok).toBe(true);
    expect(message).toMatchObject({ type: 'collect.requested', stage: 'create', mode: 'adhoc', reason: 'adhoc', targetIds: [h.ids.targetId], requestId: accepted.requestId });
    const sourceIds = (message as { sourceIds: string[] }).sourceIds;
    expect(sourceIds).toHaveLength(3);
    expect(requestTime(accepted.requestId)).toBe(Date.parse(NOW));

    const result = (path = `/api/admin/targets/${enc(h.ids.targetId)}/test/${accepted.requestId}`) => h.req('GET', path);
    expect((await check(h, 'getTargetTest', 'GET', `/api/admin/targets/${enc(h.ids.targetId)}/test/${accepted.requestId}`, 200)).status).toBe('pending');

    // What the collector does with the request.
    const measurementId = `m:req:${accepted.requestId}`;
    await h.ctx.repos.measurements.create({
      id: measurementId,
      providerRef: 'ref-1',
      targetId: h.ids.targetId,
      sourceIds,
      mode: 'adhoc',
      reason: 'adhoc',
      requestId: accepted.requestId,
      requestedAt: NOW,
      status: 'pending',
      attempts: 0,
      nextFetchAt: NOW,
      error: null,
    });
    expect((await result()).body.status).toBe('pending');
    const template = scenario.samples[0]!;
    for (const sourceId of sourceIds) {
      const { key: _k, pathKey: _p, ...rest } = template;
      await h.ctx.repos.samples.insertIfAbsent({
        ...(rest as unknown as SampleInput),
        measurementId,
        sourceId,
        mode: 'adhoc',
        scheduledAt: NOW,
        measuredAt: '2027-01-11T00:01:00Z',
        pathId: null,
      });
    }
    await h.ctx.repos.measurements.markFetched(measurementId, NOW);
    h.clock.advanceMinutes(2);
    const done = await check(h, 'getTargetTest', 'GET', `/api/admin/targets/${enc(h.ids.targetId)}/test/${accepted.requestId}`, 200);
    expect(done.status).toBe('finished');
    expect(done.samples).toHaveLength(3);

    // A request the collector never picked up times out; unknown ids are 404.
    const lost = (await h.req('POST', `/api/admin/targets/${enc(h.ids.targetId)}/test`)).body.requestId as string;
    h.clock.advanceMinutes(24 * 60);
    expect((await result(`/api/admin/targets/${enc(h.ids.targetId)}/test/${lost}`)).body.status).toBe('failed');
    expect((await result(`/api/admin/targets/${enc(h.ids.targetId)}/test/nope`)).status).toBe(404);
    expect((await h.req('POST', `/api/admin/targets/nope/test`)).status).toBe(404);
  });

  it('audit log, filterable by user, resource, action and date', async () => {
    const h = await harness();
    await h.req('PATCH', `/api/admin/targets/${enc(h.ids.targetId)}`, { label: 'x' });
    await h.req('PUT', '/api/admin/settings/detect.loss.p95_plus_points', { value: 3 });
    const all = await check(h, 'listAuditLog', 'GET', '/api/admin/audit-log', 200);
    expect(all.items.map((e: { action: string }) => e.action)).toEqual(['settings', 'update']);
    expect(all.items[1]).toMatchObject({ user: ADMIN, role: 'admin', resource: 'targets', resourceId: h.ids.targetId });
    expect(all.items[1].before.label).not.toBe('x');
    expect(all.items[1].after.label).toBe('x');
    const by = async (qs: string) => (await h.req('GET', `/api/admin/audit-log?${qs}`)).body.items.length;
    expect(await by('resource=targets')).toBe(1);
    expect(await by('action=settings')).toBe(1);
    expect(await by(`user=${enc(ADMIN)}`)).toBe(2);
    expect(await by('user=someone@example.net')).toBe(0);
    expect(await by('from=2027-01-11T00:00:01Z&to=2027-01-12T00:00:00Z')).toBe(0);
    expect(await by('from=2027-01-10T00:00:00Z&to=2027-01-12T00:00:00Z')).toBe(2);
    expect((await h.req('GET', '/api/admin/audit-log?action=bogus')).status).toBe(400);
    expect((await h.req('POST', '/api/admin/audit-log', {})).status).toBe(404);
  });

  it('settings: list and validated put', async () => {
    const h = await harness();
    const list = await check(h, 'listSettings', 'GET', '/api/admin/settings', 200);
    expect(list.items.some((s: { key: string }) => s.key === 'api.max_range_hours')).toBe(true);
    const put = await check(h, 'putSetting', 'PUT', '/api/admin/settings/detect.loss.p95_plus_points', 200, { value: 3 });
    expect(put).toMatchObject({ key: 'detect.loss.p95_plus_points', value: 3, updatedBy: ADMIN });
    const bad = await h.req('PUT', '/api/admin/settings/detect.loss.p95_plus_points', { value: 'three' });
    expect(bad.status).toBe(422);
    conforms('putSetting', 422, bad.body);
    expect((await h.req('PUT', '/api/admin/settings/no.such.key', { value: 1 })).status).toBe(422);
    expect((await h.req('PUT', '/api/admin/settings/detect.loss.p95_plus_points', {})).status).toBe(422);
    expect((await h.req('PUT', `/api/admin/settings/${ADMIN_EMAILS_KEY}`, { value: ['not-an-email'] })).status).toBe(422);
    expect((await h.req('PUT', `/api/admin/settings/${ADMIN_EMAILS_KEY}`, { value: [ADMIN, 'second@example.net'] })).status).toBe(200);
  });

  it('an admin cannot remove their own address from access.admin_emails', async () => {
    const h = await harness();
    const before = h.audits();
    const res = await h.req('PUT', `/api/admin/settings/${ADMIN_EMAILS_KEY}`, { value: ['second@example.net'] });
    expect(res.status).toBe(422);
    expect(res.body.error.message).toMatch(/your own address/);
    expect((await h.req('PUT', `/api/admin/settings/${ADMIN_EMAILS_KEY}`, { value: [] })).status).toBe(422);
    expect(h.audits()).toBe(before);
    // Case does not matter.
    expect((await h.req('PUT', `/api/admin/settings/${ADMIN_EMAILS_KEY}`, { value: [ADMIN.toUpperCase()] })).status).toBe(200);
  });

  it('the resolver endpoint is a setting; without it only IP-literal targets can be added', async () => {
    const h = await harness();
    expect((await h.req('PUT', `/api/admin/settings/${DOH_URL_KEY}`, { value: 'http://insecure.example.net/dns-query' })).status).toBe(422);
    expect((await h.req('PUT', `/api/admin/settings/${DOH_URL_KEY}`, { value: 'https://resolver.example.net/dns-query' })).status).toBe(200);
    const resolveWith = dohResolver();
    await expect(resolveWith('a.example.net', { get: () => undefined as never, raw: () => undefined })).rejects.toThrow(/no resolver configured/);
  });

  it('config export and import', async () => {
    const h = await harness();
    const doc = await check(h, 'exportConfig', 'GET', '/api/admin/config/export', 200);
    expect(doc.resources.targets).toHaveLength(1);
    expect(doc.settings.length).toBeGreaterThan(20);
    const res = await check(h, 'importConfig', 'POST', '/api/admin/config/import', 200, doc);
    expect(res).toEqual({ imported: { targets: 1 }, settings: doc.settings.length });
    const bad = await h.req('POST', '/api/admin/config/import', { ...doc, resources: { nope: [] } });
    expect(bad.status).toBe(422);
    conforms('importConfig', 422, bad.body);
  });

  it('generic list for any registered resource', async () => {
    const h = await harness({ widgets: true });
    await h.req('POST', '/api/admin/widgets', { name: 'w1', kind: 'a' });
    const page = await check(h, 'listResource', 'GET', '/api/admin/widgets', 200);
    expect(page.items).toHaveLength(1);
    expect((await h.req('GET', '/api/admin/nope')).status).toBe(404);
  });

  it('report drafts: approve', async () => {
    const h = await harness();
    expect((await h.req('POST', '/api/admin/report-drafts/nope/approve')).status).toBe(404);
    const missing = await check(h, 'approveReportDraft', 'POST', approvePath(h), 404);
    expect(missing.error.message).toMatch(/no report draft/);
    const key = await storeDraft(h);
    const before = h.audits();
    // The approver comes from the Access check; a body naming someone else is ignored.
    const body = await check(h, 'approveReportDraft', 'POST', approvePath(h), 200, { approvedBy: 'someone@example.net' });
    expect(body.draft).toMatchObject({ status: 'approved', approvedBy: ADMIN, approvedAt: NOW.replace('Z', '.000Z') });
    const stored = ReportDraft.parse(JSON.parse((await h.ctx.raw.get(key))!));
    expect(stored).toEqual(body.draft);
    expect(h.audits() - before).toBe(1);
    const row = (await h.ctx.repos.auditLog.list({ resource: 'report-drafts' }, { limit: 10 })).items[0]!;
    expect(row).toMatchObject({
      user: ADMIN,
      role: 'admin',
      action: 'update',
      resource: 'report-drafts',
      resourceId: h.ids.regionId,
      before: { status: 'draft' },
      after: { status: 'approved', approvedBy: ADMIN, approvedAt: NOW.replace('Z', '.000Z') },
    });

    // Approving again is a no-op: same draft, no audit row, nothing rewritten.
    h.clock.advanceMinutes(60);
    const again = await h.req('POST', approvePath(h));
    expect(again.status).toBe(200);
    expect(again.body).toEqual(body);
    expect(h.audits() - before).toBe(1);
    expect(ReportDraft.parse(JSON.parse((await h.ctx.raw.get(key))!))).toEqual(body.draft);

    // Other methods and sub-paths under report-drafts do not reach the generic resource layer.
    expect((await h.req('GET', approvePath(h))).status).toBe(404);
    expect((await h.req('GET', '/api/admin/report-drafts')).status).toBe(404);
  });

  it('covered every admin route', () => {
    expect([...covered].sort()).toEqual(ADMIN_ROUTES.map((r) => r.operationId).sort());
  });
});

/** A concrete request for each admin route in the contract table. */
function sampleRequests(h: Harness): { op: string; method: string; path: string; body?: unknown }[] {
  const t = enc(h.ids.targetId);
  return ADMIN_ROUTES.map((r) => {
    const path = r.path
      .replace('{targetId}', t)
      .replace('{requestId}', 'test-0-000000000000')
      .replace('{key}', 'api.max_page_size')
      .replace('{resource}', 'targets')
      .replace('{regionId}', enc(h.ids.regionId));
    const body = r.requestBody?.example;
    return { op: r.operationId, method: r.method.toUpperCase(), path, ...(body !== undefined ? { body } : {}) };
  });
}

describe('admin role', () => {
  it('refuses non-admin and unauthenticated requests on every admin route, with no audit rows', async () => {
    const h = await harness();
    for (const r of sampleRequests(h)) {
      const viewer = await h.req(r.method, r.path, r.body, h.tokens.viewer);
      expect(viewer.status, `${r.op} as viewer`).toBe(403);
      conforms(r.op, 403, viewer.body);
      const anon = await h.req(r.method, r.path, r.body, null);
      expect(anon.status, `${r.op} without token`).toBe(401);
      conforms(r.op, 401, anon.body);
    }
    expect((await h.req('GET', '/api/admin/whatever/else/here/too', undefined, null)).status).toBe(401);
    expect(h.audits()).toBe(0);
    expect(h.ctx.bus.sent).toHaveLength(0);
  });

  it('denies admin when access.admin_emails is absent', async () => {
    const h = await harness();
    h.db.exec(`DELETE FROM settings WHERE key = '${ADMIN_EMAILS_KEY}'`);
    expect((await h.req('GET', '/api/admin/_modules')).status).toBe(403);
  });

  it('stays locked when read routes are public', async () => {
    const h = await harness();
    await h.ctx.repos.settings.set('access.public_read', true, 'test', NOW);
    expect((await h.req('GET', '/api/admin/_modules', undefined, null)).status).toBe(401);
    expect((await h.req('GET', '/api/admin/_modules', undefined, h.tokens.viewer)).status).toBe(403);
  });
});

describe('audit', () => {
  it('every write route produces exactly one audit row', async () => {
    const h = await harness({ widgets: true });
    const t = enc(h.ids.targetId);
    const writes: [string, string, unknown?][] = [
      ['POST', '/api/admin/targets', { host: 'new.example.net', regionId: h.ids.regionId }],
      ['PATCH', `/api/admin/targets/${t}`, { label: 'changed' }],
      ['POST', `/api/admin/targets/${t}/test`],
      ['DELETE', `/api/admin/targets/${t}`],
      ['DELETE', `/api/admin/targets/${enc(`${h.ids.campaignId}:new.example.net:tcp:3478`)}`],
      ['PUT', '/api/admin/settings/api.max_page_size', { value: 200 }],
      ['POST', '/api/admin/widgets', { name: 'w', kind: 'a' }],
      ['POST', approvePath(h)],
    ];
    await storeDraft(h);
    for (const [method, path, body] of writes) {
      const before = h.audits();
      const res = await h.req(method, path, body);
      expect(res.status, `${method} ${path}: ${JSON.stringify(res.body)}`).toBeLessThan(300);
      expect(h.audits() - before, `${method} ${path}`).toBe(1);
    }
    const widget = (await h.req('GET', '/api/admin/widgets')).body.items[0];
    for (const [method, body] of [['PATCH', { size: 2 }], ['DELETE', undefined]] as const) {
      const before = h.audits();
      expect((await h.req(method, `/api/admin/widgets/${widget.id}`, body)).status).toBe(200);
      expect(h.audits() - before).toBe(1);
    }
    const doc = (await h.req('GET', '/api/admin/config/export')).body;
    const before = h.audits();
    expect((await h.req('POST', '/api/admin/config/import', doc)).status).toBe(200);
    expect(h.audits() - before).toBe(1);

    const actions = (h.db.sqlite.prepare('SELECT action FROM audit_log ORDER BY id').all() as { action: string }[]).map((r) => r.action);
    expect(actions).toEqual(['create', 'update', 'test', 'retire', 'delete', 'settings', 'create', 'update', 'update', 'delete', 'import']);
  });

  it('refused writes leave no audit row', async () => {
    const h = await harness();
    const refused: [string, string, unknown?][] = [
      ['POST', '/api/admin/targets', { host: 'outside.example.net', regionId: h.ids.regionId }],
      ['POST', '/api/admin/targets', { regionId: h.ids.regionId }],
      ['PATCH', '/api/admin/targets/nope', { label: 'x' }],
      ['DELETE', '/api/admin/targets/nope'],
      ['PUT', '/api/admin/settings/api.max_page_size', { value: -1 }],
      ['POST', '/api/admin/config/import', { version: 2 }],
      ['POST', '/api/admin/targets', '{not json'],
    ];
    for (const [method, path, body] of refused) expect((await h.req(method, path, body)).status).toBeGreaterThanOrEqual(400);
    expect(h.audits()).toBe(0);
  });
});

describe('report draft approval faults', () => {
  it('a viewer cannot approve; the draft and audit log stay as they were', async () => {
    const h = await harness();
    const key = await storeDraft(h);
    const res = await h.req('POST', approvePath(h), undefined, h.tokens.viewer);
    expect(res.status).toBe(403);
    expect(JSON.parse((await h.ctx.raw.get(key))!).status).toBe('draft');
    expect(h.audits()).toBe(0);
  });

  it('a stored draft that does not parse answers 500, is logged, and is not overwritten', async () => {
    const h = await harness();
    const log = captureLogger();
    h.ctx.log = log;
    for (const body of ['{not json', JSON.stringify({ kind: 'report', status: 'draft' })]) {
      const key = await storeDraft(h, body);
      const res = await h.req('POST', approvePath(h));
      expect(res.status).toBe(500);
      expect(res.body.error.code).toBe('internal');
      expect(await h.ctx.raw.get(key)).toBe(body);
    }
    expect(log.entries.filter((e) => e.level === 'error' && e.message === 'stored report draft is invalid')).toHaveLength(2);
    expect(h.audits()).toBe(0);
  });
});

describe('targets module rules', () => {
  it('validates host resolution, published ranges and overrides', async () => {
    const h = await harness();
    const create = (body: Record<string, unknown>) => h.req('POST', '/api/admin/targets', { regionId: h.ids.regionId, ...body });
    const outside = await create({ host: 'outside.example.net' });
    expect(outside.status).toBe(422);
    expect(outside.body.error.message).toBe('host: address outside published ranges; set override with a reason');
    expect((await create({ host: 'mixed.example.net' })).status).toBe(422);
    expect((await create({ host: 'nx.example.net' })).body.error.message).toBe('host: does not resolve');
    expect((await create({ host: 'broken.example.net' })).body.error.message).toMatch(/could not be resolved/);
    expect((await create({ host: '198.51.100.7' })).status).toBe(422);
    expect((await create({ host: 'outside.example.net', override: { reason: 'no' } })).status).toBe(422);

    const overridden = await create({ host: 'outside.example.net', override: { reason: 'vendor confirmed address' } });
    expect(overridden.status).toBe(201);
    expect(overridden.body.overrideReason).toBe('vendor confirmed address');
    const flat = await create({ host: 'mixed.example.net', overrideReason: 'second address is a known anycast front' });
    expect(flat.status).toBe(201);
    const literal = await create({ host: '192.0.2.99', protocol: 'ICMP', port: null });
    expect(literal.status).toBe(201);
    expect(literal.body).toMatchObject({ port: null, protocol: 'ICMP', overrideReason: null });
    const audit = h.db.sqlite.prepare("SELECT reason FROM audit_log WHERE action = 'create' ORDER BY id").all() as { reason: string | null }[];
    expect(audit.map((a) => a.reason)).toEqual(['vendor confirmed address', 'second address is a known anycast front', null]);
  });

  it('checks region, protocol and port, and refuses duplicates', async () => {
    const h = await harness();
    const create = (body: Record<string, unknown>) => h.req('POST', '/api/admin/targets', { regionId: h.ids.regionId, host: 'new.example.net', ...body });
    expect((await create({ regionId: 'nope' })).body.error.message).toBe('regionId: no such region');
    expect((await create({ protocol: 'ICMP', port: 3478 })).status).toBe(422);
    expect((await create({ protocol: 'UDP', port: null })).status).toBe(422);
    expect((await create({ port: 70000 })).status).toBe(422);
    expect((await create({})).status).toBe(201);
    const dup = await create({});
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('conflict');
    expect((await create({ port: 5061 })).status).toBe(201);
    // Moving a target onto another's identity is refused too.
    const moved = await h.req('PATCH', `/api/admin/targets/${enc(`${h.ids.campaignId}:new.example.net:tcp:5061`)}`, { port: 3478 });
    expect(moved.status).toBe(409);
  });

  it('editing host, protocol or port opens a new baseline and writes a timeline marker', async () => {
    const h = await harness();
    const path = `/api/admin/targets/${enc(h.ids.targetId)}`;
    const label = (await h.req('PATCH', path, { label: 'renamed', enabled: false })).body;
    expect(label).toMatchObject({ label: 'renamed', enabled: false, baselineEpoch: 0, state: 'active' });
    expect(await h.ctx.repos.events.get(`target-changed:${h.ids.targetId}:1`)).toBeNull();

    h.clock.advanceMinutes(5);
    const port = await h.req('PATCH', path, { port: 5061 });
    expect(port.status).toBe(200);
    expect(port.body).toMatchObject({ port: 5061, baselineEpoch: 1, state: 'learning', stateChangedAt: '2027-01-11T00:05:00.000Z' });
    const marker = await h.ctx.repos.events.get(`target-changed:${h.ids.targetId}:1`);
    expect(marker).toMatchObject({ type: 'TARGET_CHANGED', severity: 'info', targetId: h.ids.targetId, regionId: h.ids.regionId, occurredAt: '2027-01-11T00:05:00.000Z' });
    expect(marker!.detail).toMatchObject({ before: { port: 3478, baselineEpoch: 0 }, after: { port: 5061, baselineEpoch: 1 }, by: ADMIN });

    const host = await h.req('PATCH', path, { host: 'other.example.net' });
    expect(host.body).toMatchObject({ host: 'other.example.net', baselineEpoch: 2 });
    expect((await h.req('PATCH', path, { host: 'outside.example.net' })).status).toBe(422);
    expect((await h.req('PATCH', path, { protocol: 'ICMP' })).body).toMatchObject({ protocol: 'ICMP', port: null, baselineEpoch: 3 });
    expect((await h.req('PATCH', path, { state: 'active' })).body.state).toBe('learning');
  });

  it('retires a target with samples and removes one without', async () => {
    const h = await harness();
    const retired = await h.req('DELETE', `/api/admin/targets/${enc(h.ids.targetId)}`);
    expect(retired.body).toEqual({ outcome: 'retired' });
    const row = (await h.req('GET', `/api/admin/targets/${enc(h.ids.targetId)}`)).body;
    expect(row).toMatchObject({ state: 'retired', stateChangedAt: '2027-01-11T00:00:00.000Z' });
    expect((await h.req('POST', `/api/admin/targets/${enc(h.ids.targetId)}/test`)).status).toBe(409);
    const fresh = (await h.req('POST', '/api/admin/targets', { host: 'new.example.net', regionId: h.ids.regionId })).body;
    expect((await h.req('DELETE', `/api/admin/targets/${enc(fresh.id)}`)).body).toEqual({ outcome: 'deleted' });
    expect((await h.req('DELETE', `/api/admin/targets/${enc(fresh.id)}`)).status).toBe(404);
  });
});

describe('generic resource layer', () => {
  it('serves a throwaway resource from one definition, with no route code', async () => {
    const h = await harness({ widgets: true });
    const created = await h.req('POST', '/api/admin/widgets', { name: 'gear', kind: 'a', meta: { x: [1, 2] } });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ name: 'gear', kind: 'a', size: 1, active: true, meta: { x: [1, 2] } });
    expect(typeof created.body.id).toBe('string');
    const id = created.body.id as string;
    await h.req('POST', '/api/admin/widgets', { name: 'bolt', kind: 'b', active: false });
    expect((await h.req('GET', '/api/admin/widgets')).body.items.map((w: { name: string }) => w.name)).toEqual(['bolt', 'gear']);
    expect((await h.req('GET', '/api/admin/widgets?active=false')).body.items.map((w: { name: string }) => w.name)).toEqual(['bolt']);
    expect((await h.req('GET', '/api/admin/widgets?kind=c')).status).toBe(400);
    expect((await h.req('GET', `/api/admin/widgets/${id}`)).body.name).toBe('gear');
    expect((await h.req('PATCH', `/api/admin/widgets/${id}`, { size: 5 })).body.size).toBe(5);
    expect((await h.req('POST', '/api/admin/widgets', { name: 'x' })).status).toBe(422);
    expect((await h.req('POST', '/api/admin/widgets', { name: 'x', kind: 'a', bogus: 1 })).status).toBe(422);
    expect((await h.req('PATCH', `/api/admin/widgets/${id}`, { id: 'other' })).status).toBe(422);
    expect((await h.req('DELETE', `/api/admin/widgets/${id}`)).body).toEqual({ outcome: 'deleted' });
    expect((await h.req('POST', `/api/admin/widgets/${id}/test`)).status).toBe(404);
    const modules = (await h.req('GET', '/api/admin/_modules')).body.modules;
    expect(modules.find((m: { name: string }) => m.name === 'widgets')).toEqual(WIDGETS);
    expect(Object.keys((await h.req('GET', '/api/admin/config/export')).body.resources)).toEqual(['targets', 'widgets']);
  });

  it('refuses reserved, duplicate and inconsistent definitions', () => {
    expect(() => createAdminModule({ resources: () => [{ definition: { ...WIDGETS, name: 'settings' } }] })).toThrow(/reserved/);
    expect(() => createAdminModule({ resources: () => [{ definition: { ...WIDGETS, name: 'report-drafts' } }] })).toThrow(/reserved/);
    expect(() => createAdminModule({ resources: (d) => [...d, ...d] })).toThrow(/twice/);
    expect(() => createAdminModule({ resources: () => [{ definition: { ...WIDGETS, actions: ['test'] } }] })).toThrow(/action/);
  });
});

describe('config export and import', () => {
  const tableRows = (db: TestDatabase, table: string, order: string) => db.sqlite.prepare(`SELECT * FROM ${table} ORDER BY ${order}`).all();

  it('export then import into an empty database reproduces the same rows', async () => {
    const source = await harness({ widgets: true });
    await source.req('POST', '/api/admin/targets', { host: 'new.example.net', regionId: source.ids.regionId, label: 'second', notes: 'n' });
    await source.req('PATCH', `/api/admin/targets/${enc(source.ids.targetId)}`, { port: 5061 });
    await source.req('POST', '/api/admin/widgets', { name: 'gear', kind: 'a', meta: { deep: { list: [1, 'two', null] } } });
    await source.req('PUT', '/api/admin/settings/api.max_page_size', { value: 250 });
    const doc = (await source.req('GET', '/api/admin/config/export')).body;

    // The empty side: same schema and seed (campaign, regions, sources), no admin rows.
    const target = await harness({ widgets: true });
    target.db.exec('DELETE FROM events; DELETE FROM baselines; DELETE FROM samples; DELETE FROM measurements; DELETE FROM targets; DELETE FROM widgets;');
    target.db.exec(`DELETE FROM settings WHERE key <> '${ADMIN_EMAILS_KEY}'`);
    expect(tableRows(target.db, 'targets', 'id')).toEqual([]);

    const res = await target.req('POST', '/api/admin/config/import', doc);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ imported: { targets: 2, widgets: 1 }, settings: doc.settings.length });
    expect(tableRows(target.db, 'targets', 'id')).toEqual(tableRows(source.db, 'targets', 'id'));
    expect(tableRows(target.db, 'widgets', 'id')).toEqual(tableRows(source.db, 'widgets', 'id'));
    expect(tableRows(target.db, 'settings', 'key')).toEqual(tableRows(source.db, 'settings', 'key'));

    // Importing the same document again changes nothing.
    expect((await target.req('POST', '/api/admin/config/import', doc)).status).toBe(200);
    expect(tableRows(target.db, 'targets', 'id')).toEqual(tableRows(source.db, 'targets', 'id'));
  });

  it('validates the whole document before writing anything', async () => {
    const h = await harness();
    const doc = (await h.req('GET', '/api/admin/config/export')).body;
    const row = doc.resources.targets[0];
    const cases: [string, unknown, RegExp][] = [
      ['bad row', { ...doc, resources: { targets: [{ ...row, protocol: 'SCTP' }] } }, /resources\.targets\[0\]/],
      ['unknown field', { ...doc, resources: { targets: [{ ...row, extra: 1 }] } }, /resources\.targets\[0\]/],
      ['duplicate id', { ...doc, resources: { targets: [row, row] } }, /duplicate/],
      ['unknown setting', { ...doc, settings: [...doc.settings, { key: 'no.such', value: 1, updatedAt: NOW, updatedBy: 'x' }] }, /unknown setting/],
      ['bad setting', { ...doc, settings: [{ ...doc.settings[0], value: 'x' }] }, /settings\[0\]/],
      ['too many rows', { ...doc, resources: { targets: Array.from({ length: IMPORT_MAX_ROWS + 1 }, (_, i) => ({ ...row, id: `t${i}` })) } }, /import limit/],
    ];
    for (const [label, body, message] of cases) {
      const res = await h.req('POST', '/api/admin/config/import', body);
      expect(res.status, label).toBe(422);
      expect(res.body.error.message, label).toMatch(message);
    }
    expect(h.audits()).toBe(0);
    // A row that collides with another target's identity is a conflict.
    const clash = { ...doc, resources: { targets: [{ ...row, id: 'another-id' }] } };
    expect((await h.req('POST', '/api/admin/config/import', clash)).status).toBe(409);
  });

  it('refuses duplicate setting keys, counts settings toward the cap, and guards admin_emails', async () => {
    const h = await harness();
    const doc = (await h.req('GET', '/api/admin/config/export')).body;
    const row = doc.resources.targets[0];
    const s0 = doc.settings[0];
    const cases: [string, unknown, RegExp][] = [
      ['duplicate setting', { ...doc, settings: [...doc.settings, s0] }, /duplicate key/],
      [
        'rows plus settings over the cap',
        { ...doc, resources: { targets: Array.from({ length: IMPORT_MAX_ROWS - doc.settings.length + 1 }, (_, i) => ({ ...row, id: `t${i}`, host: `h${i}.example.net` })) } },
        /import limit/,
      ],
      [
        'drops the importer from admin_emails',
        { ...doc, settings: doc.settings.map((s: { key: string }) => (s.key === ADMIN_EMAILS_KEY ? { ...s, value: ['other@example.net'] } : s)) },
        /your own address/,
      ],
    ];
    for (const [label, body, message] of cases) {
      const res = await h.req('POST', '/api/admin/config/import', body);
      expect(res.status, label).toBe(422);
      expect(res.body.error.message, label).toMatch(message);
    }
    expect(h.audits()).toBe(0);
  });

  it('a failure partway through still writes one audit row recording what was written', async () => {
    const h = await harness();
    const doc = (await h.req('GET', '/api/admin/config/export')).body;
    const row = doc.resources.targets[0];
    const fresh = { ...row, id: 'fresh-id', host: 'fresh.example.net' };
    const clash = { ...row, id: 'another-id' };
    const res = await h.req('POST', '/api/admin/config/import', { ...doc, resources: { targets: [fresh, clash] } });
    expect(res.status).toBe(409);
    const audit = h.db.sqlite.prepare(`SELECT action, "after" FROM audit_log`).all() as { action: string; after: string }[];
    expect(audit).toHaveLength(1);
    expect(audit[0]!.action).toBe('import');
    expect(JSON.parse(audit[0]!.after)).toMatchObject({ imported: { targets: 1 }, failed: expect.stringMatching(/another-id/) });
  });

  it('the import audit row holds before and after of each changed setting', async () => {
    const h = await harness();
    const doc = (await h.req('GET', '/api/admin/config/export')).body;
    const settings = doc.settings.map((s: { key: string; value: unknown }) => (s.key === 'api.max_page_size' ? { ...s, value: 123 } : s));
    const old = doc.settings.find((s: { key: string }) => s.key === 'api.max_page_size').value;
    expect((await h.req('POST', '/api/admin/config/import', { ...doc, settings })).status).toBe(200);
    const audit = h.db.sqlite.prepare(`SELECT "before", "after" FROM audit_log WHERE action = 'import'`).get() as { before: string; after: string };
    expect(JSON.parse(audit.before).settings).toEqual([{ key: 'api.max_page_size', value: old }]);
    expect(JSON.parse(audit.after).settings).toEqual([{ key: 'api.max_page_size', value: 123 }]);
  });
});

describe('address checks', () => {
  it('matches IPv4 and IPv6 prefixes', () => {
    expect(cidrContains('192.0.2.0/24', '192.0.2.200')).toBe(true);
    expect(cidrContains('192.0.2.0/24', '192.0.3.1')).toBe(false);
    expect(cidrContains('192.0.2.128/25', '192.0.2.127')).toBe(false);
    expect(cidrContains('0.0.0.0/0', '203.0.113.1')).toBe(true);
    expect(cidrContains('2001:db8::/32', '2001:db8:1::5')).toBe(true);
    expect(cidrContains('2001:db8::/32', '2001:db9::1')).toBe(false);
    expect(cidrContains('2001:db8::/32', '192.0.2.1')).toBe(false);
    expect(cidrContains('::ffff:0:0/96', '::ffff:192.0.2.1')).toBe(true);
    expect(cidrContains('192.0.2.0/24', 'not-an-ip')).toBe(false);
  });

  it('keeps the targets definition in line with the contract Target shape', async () => {
    const h = await harness();
    const row = (await h.req('GET', `/api/admin/targets/${enc(h.ids.targetId)}`)).body;
    expect(Object.keys(row).sort()).toEqual(TARGETS_DEFINITION.fields.map((f) => f.name).sort());
  });
});
