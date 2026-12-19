import { ROUTES, type RouteSpec } from '@routemon/contracts';
import { describe, expect, inject, it } from 'vitest';
import { buildMockData } from '../mock/dataset';
import { createMockServer } from '../mock/server';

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
