// @vitest-environment node
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Hop, Path, api } from '@routemon/contracts';
import { describe, expect, it } from 'vitest';
import { generateClientSource } from '../scripts/gen-api-lib';
import { buildUrl } from '../src/api/client';
import { parseHash, href } from '../src/app/router';
import { chooseResolution } from '../src/lib/resolution';
import { diffPaths, groupHops, pathLabels } from '../src/lib/paths';
import { byTime, fromInputValue, ms, toInputValue } from '../src/lib/time';
import { createMeshCache } from '../src/app/meshCache';
import { THEMES } from '../src/theme/tokens';
import { changedKeys } from '../src/views/admin/AuditLog';
import { fromFieldValue } from '../src/views/admin/fields';
import { buildModel, previousDifferentPath } from '../src/views/timeline/model';
import { timelineOption } from '../src/views/timeline/options';
import { wavesOf } from '../src/views/report/ReportView';

const SRC = fileURLToPath(new URL('../src/', import.meta.url));
const walk = (dir: string): string[] => readdirSync(dir).flatMap((n) => (statSync(join(dir, n)).isDirectory() ? walk(join(dir, n)) : [join(dir, n)]));

describe('typed API client', () => {
  it('generated.ts is up to date with the contracts route table', () => {
    const committed = readFileSync(join(SRC, 'api/generated.ts'), 'utf8');
    expect(committed, 'run npm run gen:api -w @routemon/ui').toBe(generateClientSource());
  });

  it('fills path templates and drops empty query values', () => {
    expect(buildUrl('/api/regions/{regionId}/timeline', { regionId: 'a:b' }, { from: 'x', to: undefined, resolution: '' })).toBe('/api/regions/a%3Ab/timeline?from=x');
    expect(() => buildUrl('/api/samples/{sampleId}/path', {}, {})).toThrow(/sampleId/);
  });

  it('the browser bundle imports only types from contracts (no zod or schemas at runtime)', () => {
    const runtime = walk(SRC)
      .filter((f) => /\.tsx?$/.test(f))
      .filter((f) => /^import\s+(?!type\b)[^;]*from\s+['"]@routemon\/contracts['"]/m.test(readFileSync(f, 'utf8')));
    expect(runtime).toEqual([]);
  });
});

describe('shell', () => {
  it('every view is a lazily imported module', () => {
    const views = readFileSync(join(SRC, 'app/views.ts'), 'utf8');
    for (const v of ['MeshView', 'TimelineView', 'DrillView', 'IncidentList', 'IncidentDetail', 'ReportView', 'AdminView']) expect(views).toMatch(new RegExp(`import\\('[^']*${v}'\\)`));
    const app = readFileSync(join(SRC, 'app/App.tsx'), 'utf8');
    expect(app).not.toMatch(/from '\.\.\/views\//);
  });

  it('reserves a panel slot for the ask-the-data box', () => {
    const app = readFileSync(join(SRC, 'app/App.tsx'), 'utf8');
    expect(app).toMatch(/data-slot="ask-the-data"/);
  });

  it('routes round-trip through the hash', () => {
    const h = href('/timeline', { region: 'c:r', from: '2027-01-09T16:00:00Z', none: undefined });
    const r = parseHash(h);
    expect(r).toEqual({ path: '/timeline', segments: ['timeline'], query: { region: 'c:r', from: '2027-01-09T16:00:00Z' } });
  });

  it('compares timestamps as times, not strings', () => {
    // Same instant, different spellings; and a string order that disagrees with time order.
    expect(ms('2027-01-09T17:00:00Z')).toBe(ms('2027-01-09T17:00:00.000Z'));
    expect('2027-01-09T17:00:00.500Z' < '2027-01-09T17:00:00Z').toBe(true);
    expect(byTime('2027-01-09T17:00:00.500Z', '2027-01-09T17:00:00Z')).toBeGreaterThan(0);
    expect(['2027-01-09T17:00:01Z', '2027-01-09T17:00:00.500Z'].sort(byTime)).toEqual(['2027-01-09T17:00:00.500Z', '2027-01-09T17:00:01Z']);
  });

  it('caches mesh reads: one request per campaign and instant, names from any cached mesh, failures dropped', async () => {
    const calls: string[] = [];
    let fail = true;
    const cache = createMeshCache(async (campaignId, at) => {
      calls.push(`${campaignId}@${at}`);
      if (campaignId === 'bad' && fail) throw new Error('boom');
      return { campaignId, at, sources: [], targets: [], regions: [], cells: [] } as api.MeshResponse;
    });
    await cache.at('c1', '2027-01-09T17:00:00Z');
    await cache.at('c1', '2027-01-09T17:00:00.000Z');
    await cache.names('c1', '2027-01-10T00:00:00Z');
    expect(calls).toEqual(['c1@2027-01-09T17:00:00Z']);
    await cache.names('c2', '2027-01-10T00:00:00Z');
    expect(calls).toHaveLength(2);
    await expect(cache.at('bad', '2027-01-09T17:00:00Z')).rejects.toThrow('boom');
    fail = false;
    await cache.at('bad', '2027-01-09T17:00:00Z');
    expect(calls.filter((c) => c.startsWith('bad'))).toHaveLength(2);
    const ctrl = new AbortController();
    const pending = cache.at('c3', '2027-01-09T17:00:00Z', ctrl.signal);
    ctrl.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('reads datetime inputs as UTC', () => {
    expect(fromInputValue('2027-01-09T17:03')).toBe('2027-01-09T17:03:00Z');
    expect(toInputValue('2027-01-09T17:03:00Z')).toBe('2027-01-09T17:03');
    expect(fromInputValue('nonsense')).toBeNull();
  });
});

describe('scale: charts ask for the visible range at a bounded resolution', () => {
  it('chooses resolution by range length', () => {
    expect(chooseResolution('2027-01-09T00:00:00Z', '2027-01-09T23:00:00Z')).toBe('raw');
    expect(chooseResolution('2027-01-09T00:00:00Z', '2027-01-12T00:00:00Z')).toBe('5m');
    expect(chooseResolution('2027-01-01T00:00:00Z', '2027-01-30T00:00:00Z')).toBe('1h');
  });
});

const hop = (ttl: number, asn: number | null, address: string | null): Hop => ({
  ttl,
  answered: address !== null,
  address,
  hostname: null,
  asn,
  asnName: null,
  sent: 16,
  received: address ? 16 : 0,
  lossPct: address ? 0 : null,
  rttBestMs: null,
  rttAvgMs: address ? ttl : null,
  rttWorstMs: null,
});
const path = (id: number, hops: Hop[]): Path => ({ id, ipHash: `ip${id}`, asHash: `as${id}`, hops, hopCount: hops.length, firstSeenAt: '2027-01-09T17:00:00Z', enrichedAt: '2027-01-09T17:00:00Z' });

describe('hop grouping and diff', () => {
  const before = path(1, [hop(1, 64501, '203.0.113.1'), hop(2, 64502, '203.0.113.33'), hop(3, 64496, '198.51.100.1'), hop(4, null, null), hop(5, null, null), hop(6, 64496, '192.0.2.10')]);
  const after = path(2, [hop(1, 64501, '203.0.113.1'), hop(2, 64503, '203.0.113.65'), hop(3, 64496, '198.51.100.1'), hop(4, null, null), hop(5, null, null), hop(6, 64500, '192.0.2.10')]);

  it('groups answered hops by AS and silent hops into an unresolved segment', () => {
    const blocks = groupHops(after.hops);
    expect(blocks.map((b) => (b.kind === 'as' ? b.asn : 'unresolved'))).toEqual([64501, 64503, 64496, 'unresolved', 64500]);
    expect(blocks[3]!.hops.map((h) => h.ttl)).toEqual([4, 5]);
  });

  it('finds added and removed ASNs and changed hops', () => {
    const d = diffPaths(before, after);
    expect([...d.addedAsns].sort()).toEqual([64500, 64503]);
    expect([...d.removedAsns]).toEqual([64502]);
    expect([...d.changedTtls]).toEqual([2]);
  });

  it('labels distinct paths in order of first appearance', () => {
    expect([...pathLabels(['a', 'b', null, 'a', 'c'])].map(([h, l]) => `${h}=${l.label}`)).toEqual(['a=P1', 'b=P2', 'c=P3']);
  });
});

describe('timeline model and chart option', () => {
  const pt = (t: string, sampleId: number, asHash: string | null, extra: Partial<api.TimelinePoint> = {}): api.TimelinePoint => ({
    t,
    sampleId,
    status: 'ok',
    pathId: asHash ? sampleId : null,
    asHash,
    reached: true,
    lossPct: 0,
    rttAvgMs: 10,
    ...extra,
  });
  const data: api.TimelineResponse = {
    regionId: 'r',
    from: '2027-01-09T16:00:00Z',
    to: '2027-01-09T18:00:00Z',
    resolution: 'raw',
    window: { start: '2027-01-09T17:00:00Z', end: '2027-01-09T19:00:00Z' },
    bgpLane: { states: [], updateBuckets: [], gaps: [] },
    sourceLanes: [
      {
        sourceId: 's',
        targetId: 't',
        points: [
          pt('2027-01-09T16:00:00Z', 1, 'h1'),
          pt('2027-01-09T16:02:00Z', 2, 'h1'),
          pt('2027-01-09T16:04:00Z', 3, null, { status: 'probe_offline', reached: null, lossPct: null, rttAvgMs: null }),
          pt('2027-01-09T17:04:00Z', 4, 'h2', { lossPct: 33.3 }),
          pt('2027-01-09T17:06:00Z', 5, 'h2'),
        ],
        gaps: [{ id: 'g', feed: 'poll', startedAt: '2027-01-09T16:04:00Z', endedAt: '2027-01-09T17:04:00Z', reason: 'no result: probe_offline' }],
      },
    ],
    events: [],
    truncated: false,
  };
  const model = buildModel(data, { sources: new Map(), targets: new Map() }, { sourceId: 's', targetId: 't' });

  it('splits a lane into path segments and keeps gaps', () => {
    const lane = model.lanes[0]!;
    expect(lane.selected).toBe(true);
    expect(lane.segments.map((s) => [s.label, s.start, s.end, s.samples])).toEqual([
      ['P1', '2027-01-09T16:00:00Z', '2027-01-09T17:04:00Z', 2],
      ['P2', '2027-01-09T17:04:00Z', '2027-01-09T17:06:00Z', 2],
    ]);
    expect(lane.maxLossPct).toBe(33.3);
    expect(previousDifferentPath(lane, 5)?.sampleId).toBe(2);
  });

  it('draws gaps as gaps: shaded area and a break in the RTT line', () => {
    const opt = timelineOption(data, model, THEMES.light) as unknown as { series: { id: string; data: unknown[][]; markArea?: { data: { 0: { name?: string } }[] } }[] };
    const loss = opt.series.find((s) => s.id === 'lane-0-loss')!;
    expect(loss.markArea!.data.map((d) => d[0].name)).toEqual(['window', 'P1', 'P2', 'no data']);
    // The offline sample has no bar (never read as loss)...
    expect(loss.data).toHaveLength(4);
    // ...and the RTT line has nulls across the gap.
    const rtt = opt.series.find((s) => s.id === 'lane-0-rtt')!;
    expect(rtt.data.filter((d) => (d as unknown[])[1] === null).length).toBeGreaterThanOrEqual(2);
  });
});

describe('admin helpers', () => {
  const field = { name: 'port', column: 'port', type: 'integer', label: 'Port', required: false, readOnly: false, listed: true, filterable: false } as const;
  it('converts form values by field type', () => {
    expect(fromFieldValue(field, '3478')).toBe(3478);
    expect(fromFieldValue(field, '')).toBeNull();
    expect(() => fromFieldValue(field, '3.5')).toThrow(/whole number/);
    expect(() => fromFieldValue({ ...field, required: true }, '')).toThrow(/required/);
    expect(fromFieldValue({ ...field, type: 'json' }, '{"a":1}')).toEqual({ a: 1 });
  });
  it('names changed keys between audit before and after', () => {
    expect(changedKeys({ a: 1, b: 2 }, { a: 1, b: 3, c: 4 })).toEqual(['b', 'c']);
    expect(changedKeys(null, { a: 1 })).toEqual(['a']);
  });
});

describe('report', () => {
  it('groups regions into waves by window date', () => {
    const r = (id: string, start: string) => ({ id, campaignId: 'c', name: id, awsRegion: id, asn: 64500, windowStart: start, windowEnd: start, enabled: true });
    expect(wavesOf([r('b', '2027-01-16T17:00:00Z'), r('a', '2027-01-09T17:00:00Z'), r('c', '2027-01-09T20:00:00Z')]).map((w) => [w.id, w.regions.map((x) => x.id)])).toEqual([
      ['2027-01-09', ['a', 'c']],
      ['2027-01-16', ['b']],
    ]);
  });
});
