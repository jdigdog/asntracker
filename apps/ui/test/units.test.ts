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
import { describePaths, diffPaths, groupHops, pathLabels } from '../src/lib/paths';
import { byTime, fmtAgo, fmtTick, fromInputValue, ms, toInputValue } from '../src/lib/time';
import { createMeshCache } from '../src/app/meshCache';
import { THEMES } from '../src/theme/tokens';
import { changedKeys } from '../src/views/admin/AuditLog';
import { fromFieldValue } from '../src/views/admin/fields';
import { buildModel, mergeAlternating, previousDifferentPath, type PathSegment } from '../src/views/timeline/model';
import { timelineOption, tooltipText } from '../src/views/timeline/options';
import { wavesOf } from '../src/views/report/ReportView';
import { incidentHeadline } from '../src/views/incidents/headline';
import { layoutPathGraph } from '../src/lib/pathGraph';
import { mergeAsLinks, sankeyOption } from '../src/views/drill/DrillView';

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

describe('readability helpers', () => {
  const seg = (hash: string, i: number): PathSegment => ({
    asHash: hash,
    label: hash === 'a' ? 'P1' : hash === 'b' ? 'P2' : 'P3',
    colorIndex: 0,
    start: `2027-01-09T17:0${i}:00Z`,
    end: `2027-01-09T17:0${i + 1}:00Z`,
    samples: 1,
  });

  it('collapses a lane flipping between two paths into one load-balanced band', () => {
    const out = mergeAlternating(['c', 'a', 'b', 'a', 'b', 'a', 'c'].map(seg));
    expect(out.map((s) => [s.label, s.samples, !!s.balanced])).toEqual([
      ['P3', 1, false],
      ['P1/P2', 5, true],
      ['P3', 1, false],
    ]);
    expect(out[1]!.start).toBe('2027-01-09T17:01:00Z');
    expect(out[1]!.end).toBe('2027-01-09T17:06:00Z');
  });

  it('never folds a long-held path into a load-balanced band (the migration flip itself)', () => {
    const long = (s: PathSegment) => ({ ...s, samples: 120 });
    const segs = ['a', 'b', 'a', 'b'].map(seg);
    segs[0] = long(segs[0]!);
    segs[3] = long(segs[3]!);
    expect(mergeAlternating(segs).map((s) => s.label)).toEqual(['P1', 'P2', 'P1', 'P2']);
    // A long stretch, then real flapping, then a long stretch: only the flapping folds.
    const mixed = ['c', 'a', 'b', 'a', 'b', 'c'].map(seg);
    mixed[0] = long(mixed[0]!);
    mixed[5] = long(mixed[5]!);
    expect(mergeAlternating(mixed).map((s) => [s.label, !!s.balanced])).toEqual([
      ['P3', false],
      ['P1/P2', true],
      ['P3', false],
    ]);
  });

  it('keeps real path changes (fewer than four alternations) as they are', () => {
    expect(mergeAlternating(['a', 'b', 'a'].map(seg)).map((s) => s.label)).toEqual(['P1', 'P2', 'P1']);
    expect(mergeAlternating(['a', 'b', 'c', 'a'].map(seg)).map((s) => s.label)).toEqual(['P1', 'P2', 'P3', 'P1']);
  });

  it('names each path by the networks that set it apart', () => {
    const hop = (ttl: number, asn: number | null, asnName: string | null): Hop => ({
      ttl, answered: asn !== null, address: asn ? `192.0.2.${ttl}` : null, hostname: null, asn, asnName,
      sent: 10, received: 10, lossPct: 0, rttBestMs: 1, rttAvgMs: 1, rttWorstMs: 1,
    });
    const path = (hops: Hop[]) => ({ hops }) as unknown as Path;
    const text = describePaths([
      ['h1', path([hop(1, 64501, 'Access'), hop(2, 64502, 'Old Transit'), hop(3, 64496, null)])],
      ['h2', path([hop(1, 64501, 'Access'), hop(2, 64503, 'New Transit'), hop(3, null, null), hop(4, 64500, 'Region')])],
      ['h3', null],
    ]);
    expect(text('h1')).toBe('via AS64502 Old Transit \u2192 AS64496');
    expect(text('h2')).toBe('via AS64503 New Transit \u2192 AS64500 Region');
    expect(text('h3')).toBe('');
    expect(text(null)).toBe('');
  });

  it('crosshair tooltip lists path, loss, RTT and events in words, escaped', () => {
    const html = tooltipText([
      { seriesId: 'lane-0-loss', axisValue: Date.parse('2027-01-09T17:04:00Z'), data: { value: ['t', 33.3, 1], path: 'P2 via <b>x</b>', lane: 'Metro A \u2192 Target' } },
      { seriesId: 'lane-0-rtt', data: ['t', 11, 1] },
      { seriesId: 'lane-0-events', data: { value: ['t', 92, 'e'], name: 'Loss', severity: 'medium' } },
    ]);
    expect(html).toContain('2027-01-09 17:04 UTC');
    expect(html).toContain('<strong>Metro A \u2192 Target</strong>');
    expect(html).toContain('Path P2 via &#60;b&#62;x&#60;/b&#62;');
    expect(html).toContain('Loss 33.3%');
    expect(html).toContain('RTT 11.0 ms');
    expect(html).toContain('<strong>Loss</strong>, medium severity');
  });

  it('formats relative times and date ticks', () => {
    const now = '2027-01-09T18:30:00Z';
    expect(fmtAgo('2027-01-09T18:29:40Z', now)).toBe('just now');
    expect(fmtAgo('2027-01-09T18:18:00Z', now)).toBe('12 min ago');
    expect(fmtAgo('2027-01-09T14:30:00Z', now)).toBe('4.0 h ago');
    expect(fmtAgo('2027-01-09T18:35:00Z', now)).toBe('in 5 min');
    expect(fmtTick(Date.parse('2027-01-09T00:00:00Z'))).toBe('Jan 9');
    expect(fmtTick(Date.parse('2027-01-09T17:30:00Z'))).toBe('17:30');
  });
});

describe('AS_PATH Sankey', () => {
  const data = {
    prefix: '192.0.2.0/24',
    from: '2027-01-09T16:48:00Z',
    to: '2027-01-09T17:18:00Z',
    nodes: [
      { id: '0:64502', asn: 64502 },
      { id: '1:64496', asn: 64496 },
      { id: '1:64502', asn: 64502 },
      { id: '2:64496', asn: 64496 },
      { id: '2:64500', asn: 64500 },
    ],
    links: [
      { source: '0:64502', target: '1:64496', value: 1 },
      { source: '1:64502', target: '2:64496', value: 2 },
      { source: '1:64496', target: '2:64500', value: 3 },
    ],
  } as unknown as api.AsPathsResponse;

  it('merges links of the same ASN pair at different path positions', () => {
    expect(mergeAsLinks(data)).toEqual([
      { from: 64496, to: 64500, paths: 3 },
      { from: 64502, to: 64496, paths: 3 },
    ]);
  });

  it('marks the region ASN and gives an ASN one colour at every position', () => {
    const opt = sankeyOption(data, THEMES.light, 64500) as unknown as { series: { data: { name: string; itemStyle: { color: string; borderWidth?: number } }[]; label: { formatter: (p: { name: string }) => string } }[] };
    const nodes = new Map(opt.series[0]!.data.map((n) => [n.name, n.itemStyle]));
    expect(nodes.get('2:64500')).toMatchObject({ color: THEMES.light.ok, borderWidth: 2 });
    expect(nodes.get('0:64502')!.color).toBe(nodes.get('1:64502')!.color);
    expect(opt.series[0]!.label.formatter({ name: '2:64500' })).toBe('AS64500 (region ASN)');
  });
});

describe('incident headline', () => {
  const inc = (eventCounts: Record<string, number>, affected: { eventTypes: string[] }[]) =>
    ({ openedAt: '2027-01-09T17:03:00Z', summary: { eventCounts, sourcesAffected: affected, durationMinutes: 13.5 } }) as unknown as Parameters<typeof incidentHeadline>[0];

  it('leads with the most visible event type and keeps acronyms', () => {
    expect(incidentHeadline(inc({ AS_PATH_SHIFT: 4, LOSS: 1, ORIGIN_CHANGE: 1, MOAS: 1 }, [{ eventTypes: ['AS_PATH_SHIFT', 'LOSS'] }, { eventTypes: ['AS_PATH_SHIFT'] }]))).toBe(
      'Loss from 1 source, with origin change, multiple origins and 1 more, 13.5 min',
    );
    expect(incidentHeadline(inc({ AS_PATH_SHIFT: 2 }, [{ eventTypes: ['AS_PATH_SHIFT'] }, { eventTypes: ['AS_PATH_SHIFT'] }]))).toBe('AS path shift from 2 sources, 13.5 min');
  });

  it('says an open incident is in progress', () => {
    expect(incidentHeadline({ openedAt: '2027-01-09T17:03:00Z', summary: null } as unknown as Parameters<typeof incidentHeadline>[0])).toBe('In progress');
  });
});

describe('path visualization layout', () => {
  const hop = (ttl: number, address: string | null, asn: number | null, lossPct = 0): Hop => ({
    ttl, answered: address !== null, address, hostname: null, asn, asnName: asn ? `Net ${asn}` : null,
    sent: 10, received: 10, lossPct: address ? lossPct : null, rttBestMs: 1, rttAvgMs: address ? ttl : null, rttWorstMs: 1,
  });
  const path = (hops: Hop[]) => ({ hops }) as unknown as Path;
  const before = path([hop(1, '203.0.113.1', 64501), hop(2, '203.0.113.33', 64502), hop(3, null, null), hop(4, null, null), hop(5, '192.0.2.10', 64496)]);
  const after = path([hop(1, '203.0.113.1', 64501), hop(2, '203.0.113.65', 64503), hop(3, null, null), hop(4, null, null), hop(5, '192.0.2.10', 64500, 33.3)]);

  it('puts shared hops in the middle, removed above and added below', () => {
    const g = layoutPathGraph(before, after);
    const by = new Map(g.nodes.map((n) => [n.id, n]));
    expect(g.compare).toBe(true);
    expect(by.get('source')).toMatchObject({ side: 'both', row: 1, col: 0 });
    expect(by.get('ip:203.0.113.1')).toMatchObject({ side: 'both', row: 1, col: 1 });
    expect(by.get('ip:203.0.113.33')).toMatchObject({ side: 'before', row: 0, col: 2 });
    expect(by.get('ip:203.0.113.65')).toMatchObject({ side: 'after', row: 2, col: 2 });
    // The two silent hops are one node in one column, shared by both paths.
    expect(by.get('silent:3-4')).toMatchObject({ kind: 'silent', side: 'both', col: 3, ttlFrom: 3, ttlTo: 4 });
    // The target is shared; the card shows the after values and remembers the before ones.
    const target = by.get('ip:192.0.2.10')!;
    // Same address, now announced from a different AS: the node shows the current network.
    expect(target).toMatchObject({ side: 'both', col: 4, asn: 64500 });
    expect(target.hop!.lossPct).toBe(33.3);
    expect(target.beforeHop!.lossPct).toBe(0);
    expect(g.cols).toBe(5);
    expect(g.rowsUsed).toEqual([0, 1, 2]);
    const sides = Object.fromEntries(g.links.map((l) => [`${l.from}>${l.to}`, l.side]));
    expect(sides).toMatchObject({
      'source>ip:203.0.113.1': 'both',
      'ip:203.0.113.1>ip:203.0.113.33': 'before',
      'ip:203.0.113.1>ip:203.0.113.65': 'after',
    });
  });

  it('never draws a link backwards when the paths reach a shared hop at different hop numbers', () => {
    const b = path([hop(1, '203.0.113.1', 64501), hop(2, '203.0.113.2', 64502), hop(3, '203.0.113.3', 64502), hop(4, '192.0.2.10', 64500)]);
    const a = path([hop(1, '203.0.113.1', 64501), hop(2, '192.0.2.10', 64500)]);
    const g = layoutPathGraph(b, a);
    const col = new Map(g.nodes.map((n) => [n.id, n.col]));
    for (const l of g.links) expect(col.get(l.to)!, `${l.from}>${l.to}`).toBeGreaterThan(col.get(l.from)!);
  });

  it('survives two paths that visit shared hops in opposite orders', () => {
    const b = path([hop(1, '203.0.113.1', 64501), hop(2, '203.0.113.2', 64502), hop(3, '203.0.113.3', 64503)]);
    const a = path([hop(1, '203.0.113.1', 64501), hop(2, '203.0.113.3', 64503), hop(3, '203.0.113.2', 64502)]);
    expect(layoutPathGraph(b, a).nodes).toHaveLength(4);
  });

  it('with one path, nothing is added or removed', () => {
    const g = layoutPathGraph(null, after);
    expect(g.compare).toBe(false);
    expect(g.nodes.every((n) => n.side === 'both' && n.row === 1)).toBe(true);
    expect(g.links.every((l) => l.side === 'both')).toBe(true);
    expect(g.rowsUsed).toEqual([1]);
  });
});
