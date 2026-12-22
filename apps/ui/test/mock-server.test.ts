import { ROUTES, type ResourceDefinition, type RouteSpec } from '@routemon/contracts';
import { describe, expect, inject, it } from 'vitest';
import { buildMockData, REAL_ADMIN_MODULES } from '../mock/dataset';
import { createMockServer } from '../mock/server';
import { extraModule } from './helpers';

/*
 * The mock server is generated from the route table: every route answers, and every answer
 * parses with the response schema the route spec declares for that status.
 */

function requestFor(route: RouteSpec, data: ReturnType<typeof buildMockData>): { url: string; body?: unknown } {
  const region = data.regions.find((r) => data.samples.some((s) => s.regionId === r.id))!;
  const target = data.targets.find((t) => t.regionId === region.id)!;
  const event = data.events.find((e) => e.type === 'AS_PATH_SHIFT')!;
  const values: Record<string, string> = {
    campaignId: data.campaigns[0]!.id,
    regionId: region.id,
    sampleId: String(data.samples[0]!.id),
    eventId: event.id,
    incidentId: data.incidents[0]!.id,
    targetId: target.id,
    requestId: 'req-0001',
    key: 'detect.loss.p95_plus_points',
    resource: 'targets',
    asns: [...new Set([region.asn, ...data.paths.flatMap((p) => p.hops.flatMap((h) => (h.asn === null ? [] : [h.asn])))])].slice(0, 100).join(','),
    prefix: data.watchedPrefixes[0]!.prefix,
    from: new Date(Date.parse(region.windowStart) - 3_600_000).toISOString(),
    to: new Date(Date.parse(region.windowEnd) + 3_600_000).toISOString(),
  };
  const path = route.path.replace(/\{(\w+)\}/g, (_, n: string) => encodeURIComponent(values[n]!));
  const qs = new URLSearchParams();
  for (const p of route.params) if (p.in === 'query' && p.required) qs.set(p.name, values[p.name]!);
  const url = qs.size ? `${path}?${qs}` : path;
  const bodies: Record<string, unknown> = {
    createTarget: { host: 'new-host.example.net', regionId: region.id, protocol: 'TCP', port: 3478 },
    updateTarget: { label: 'renamed' },
    putSetting: { value: 3 },
    importConfig: { version: 1, exportedAt: data.now, resources: { targets: [] }, settings: [] },
  };
  return { url, body: bodies[route.operationId] };
}

describe('mock server', () => {
  it('loads every fixture scenario', () => {
    const names = inject('scenarios');
    expect(names.length).toBeGreaterThan(0);
    const data = buildMockData(inject('scenarios'));
    expect(data.campaigns).toHaveLength(names.length);
    expect(data.events.length).toBeGreaterThan(0);
    expect(data.incidents.length).toBeGreaterThan(0);
  });

  it('answers every route in the route table with a response that parses with its schema', async () => {
    const data = buildMockData(inject('scenarios'));
    const server = createMockServer(data);
    // Run the test action before reading its result.
    const ordered = [...ROUTES].sort((a, b) => Number(a.operationId === 'getTargetTest') - Number(b.operationId === 'getTargetTest') || Number(a.method === 'delete') - Number(b.method === 'delete'));
    for (const route of ordered) {
      const { url, body } = requestFor(route, data);
      const res = await server.handle({ method: route.method, url, body });
      const spec = route.responses[res.status];
      expect(spec, `${route.operationId} answered ${res.status}: ${JSON.stringify(res.body)}`).toBeDefined();
      expect(res.status, route.operationId).toBeLessThan(300);
      const parsed = spec!.schema.safeParse(res.body);
      expect(parsed.success, `${route.operationId}: ${parsed.success ? '' : parsed.error.message}`).toBe(true);
    }
  });

  it('refuses admin routes to viewers and validates parameters', async () => {
    const data = buildMockData(inject('scenarios'));
    const viewer = createMockServer(data, { role: 'viewer' });
    expect((await viewer.handle({ method: 'GET', url: '/api/admin/_modules' })).status).toBe(403);
    expect((await viewer.handle({ method: 'GET', url: '/api/me' })).body).toMatchObject({ role: 'viewer' });
    const r = data.regions[0]!;
    const tooLong = await viewer.handle({ method: 'GET', url: `/api/regions/${encodeURIComponent(r.id)}/timeline?from=2027-01-01T00:00:00Z&to=2027-01-20T00:00:00Z` });
    expect(tooLong).toMatchObject({ status: 400, body: { error: { code: 'range_too_large' } } });
    expect((await viewer.handle({ method: 'GET', url: '/api/mesh' })).status).toBe(400);
  });

  it('computes every mesh cell state the scenario produces', async () => {
    const data = buildMockData(inject('scenarios'));
    const server = createMockServer(data);
    const campaignId = data.campaigns[0]!.id;
    const seen = new Set<string>();
    for (const at of ['2027-01-07T15:00:00Z', '2027-01-09T16:30:00Z', '2027-01-09T17:05:00Z', '2027-01-09T17:20:00Z', '2027-01-09T17:41:00Z']) {
      const res = await server.handle({ method: 'GET', url: `/api/mesh?campaignId=${campaignId}&at=${at}` });
      for (const c of (res.body as { cells: { state: string }[] }).cells) seen.add(c.state);
    }
    expect([...seen].sort()).toEqual(['degraded', 'learning', 'no_data', 'path_shifted', 'unchanged', 'unreachable']);
  });
});

describe('mock admin matches the real admin module', () => {
  const fresh = () => {
    const data = buildMockData(inject('scenarios'));
    return { data, server: createMockServer(data) };
  };

  it('serves the real targets definition from _modules (snapshot of the worker definition)', async () => {
    const { server } = fresh();
    const res = await server.handle({ method: 'GET', url: '/api/admin/_modules' });
    const targets = (res.body as { modules: ResourceDefinition[] }).modules.find((m) => m.name === 'targets')!;
    expect(targets.idStrategy).toBe('client');
    expect(targets.fields).toHaveLength(16);
    expect(targets.fields.map((f) => f.name)).toEqual(expect.arrayContaining(['probeType', 'overrideReason', 'baselineEpoch']));
    expect(REAL_ADMIN_MODULES[0]).toEqual(targets);
  });

  it('creates a target without probeType (the server fills it) and reads a flat overrideReason', async () => {
    const { data, server } = fresh();
    const region = data.regions[0]!;
    const inRange = await server.handle({ method: 'POST', url: '/api/admin/targets', body: { host: 'Fresh.Example.net', regionId: region.id } });
    expect(inRange.status).toBe(201);
    expect(inRange.body).toMatchObject({ host: 'fresh.example.net', probeType: data.campaigns[0]!.defaultProbe.type, overrideReason: null });
    const refused = await server.handle({ method: 'POST', url: '/api/admin/targets', body: { host: '198.51.100.9', regionId: region.id } });
    expect(refused.status).toBe(422);
    const short = await server.handle({ method: 'POST', url: '/api/admin/targets', body: { host: '198.51.100.9', regionId: region.id, overrideReason: 'no' } });
    expect(short.status).toBe(422);
    const ok = await server.handle({ method: 'POST', url: '/api/admin/targets', body: { host: '198.51.100.9', regionId: region.id, overrideReason: 'lab host' } });
    expect(ok).toMatchObject({ status: 201, body: { overrideReason: 'lab host' } });
    const icmpWithPort = await server.handle({ method: 'POST', url: '/api/admin/targets', body: { host: 'x.example.net', regionId: region.id, protocol: 'ICMP', port: 3478 } });
    expect(icmpWithPort.status).toBe(422);
  });

  it('list takes filterable fields as exact-match query parameters, like listRows', async () => {
    const { data, server } = fresh();
    const get = (qs: string) => server.handle({ method: 'GET', url: `/api/admin/targets?${qs}` });
    const learning = (await get('state=learning')).body as { items: { state: string }[] };
    expect(learning.items.length).toBeGreaterThan(0);
    expect(learning.items.every((t) => t.state === 'learning')).toBe(true);
    const host = data.targets[0]!.host;
    expect(((await get(`host=${host}`)).body as { items: unknown[] }).items).toHaveLength(data.targets.filter((t) => t.host === host).length);
    expect(((await get(`host=${host.slice(0, 4)}`)).body as { items: unknown[] }).items).toHaveLength(0);
    // Not filterable (port) is ignored; an invalid value for a filterable field is refused.
    expect(((await get('port=1')).body as { items: unknown[] }).items).toHaveLength(data.targets.length);
    expect((await get('enabled=maybe')).status).toBe(400);
    expect((await get('state=gone')).status).toBe(400);
  });

  it('audit log applies the action filter after paging, so a page can be empty with a cursor', async () => {
    const { data, server } = fresh();
    data.settings.find((s) => s.key === 'api.max_page_size')!.value = 2;
    for (let i = 0; i < 4; i++) await server.handle({ method: 'PATCH', url: `/api/admin/targets/${encodeURIComponent(data.targets[0]!.id)}`, body: { label: `l${i}` } });
    const first = (await server.handle({ method: 'GET', url: '/api/admin/audit-log?action=import' })).body as { items: unknown[]; nextCursor: string | null };
    expect(first.items).toHaveLength(0);
    expect(first.nextCursor).not.toBeNull();
  });

  it('generic create and update refuse keys that are not writable fields (strict, like createSchemaFor)', async () => {
    const data = buildMockData(inject('scenarios'), { extraModules: [extraModule()] });
    const server = createMockServer(data);
    const bad = await server.handle({ method: 'POST', url: '/api/admin/maintenance-notes', body: { title: 't', override: { reason: 'x' } } });
    expect(bad.status).toBe(422);
    const good = await server.handle({ method: 'POST', url: '/api/admin/maintenance-notes', body: { title: 't' } });
    expect(good.status).toBe(201);
    const patch = await server.handle({ method: 'PATCH', url: `/api/admin/maintenance-notes/${(good.body as { id: string }).id}`, body: { id: 'other' } });
    expect(patch.status).toBe(422);
  });
});
