import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/preact';
import type { AsnInfo, api } from '@routemon/contracts';
import { describe, expect, it, vi } from 'vitest';
import { createMockServer } from '../mock/server';
import { asnColour, asnColourer, TRANSIT_SLOTS } from '../src/lib/asnColours';
import { createAsnDirectory, MAX_ASNS_PER_CALL, NULL_NAME_RETRIES, RETRY_NULL_AFTER_MS, type AsnBatchLoader } from '../src/lib/asnDirectory';
import { asnNamesFrom } from '../src/lib/asnNames';
import { describePaths } from '../src/lib/paths';
import { contrast } from '../src/theme/contrast';
import { displayState, STATE_META, THEMES } from '../src/theme/tokens';
import type { TimelineModel } from '../src/views/timeline/model';
import { timelineOption } from '../src/views/timeline/options';
import { sankeyOption } from '../src/views/drill/DrillView';
import { hashOf, mockData, renderApp } from './helpers';

vi.mock('../src/charts/echarts', () => import('./fake-echarts'));

/** A loader that records calls and answers from a name function (null name, role other). */
function recorder(nameOf: (asn: number) => string | null = (a) => `NET-${a}`, fail?: (call: number) => boolean) {
  const calls: { campaignId: string; asns: number[] }[] = [];
  const load: AsnBatchLoader = async (campaignId, asns) => {
    calls.push({ campaignId, asns });
    if (fail?.(calls.length)) throw new Error('boom');
    return asns.map((asn): AsnInfo => ({ asn, name: nameOf(asn), role: 'other' }));
  };
  return { calls, load };
}

describe('ASN directory client', () => {
  it('merges requests made in the same tick into one call and removes duplicates', async () => {
    const { calls, load } = recorder();
    const dir = createAsnDirectory(load);
    const [a, b] = await Promise.all([dir.resolve('c1', [3, 1, 2, 1]), dir.resolve('c1', [2, 3, 4])]);
    expect(calls).toEqual([{ campaignId: 'c1', asns: [3, 1, 2, 4] }]);
    expect([...a.keys()]).toEqual([3, 1, 2]);
    expect(b.get(4)?.name).toBe('NET-4');
  });

  it('splits into calls of at most 100 ASNs', async () => {
    const { calls, load } = recorder();
    const dir = createAsnDirectory(load);
    const asns = Array.from({ length: 250 }, (_, i) => 1000 + i);
    const got = await dir.resolve('c1', asns);
    expect(calls.map((c) => c.asns.length)).toEqual([MAX_ASNS_PER_CALL, MAX_ASNS_PER_CALL, 50]);
    expect(new Set(calls.flatMap((c) => c.asns)).size).toBe(250);
    expect(got.size).toBe(250);
  });

  it('caches per campaign for the session: known and in-flight ASNs are not asked again', async () => {
    const { calls, load } = recorder();
    const dir = createAsnDirectory(load);
    const first = dir.resolve('c1', [1, 2]);
    await Promise.resolve();
    // Asked while the first call is in flight: waits for it instead of asking again.
    const second = dir.resolve('c1', [2]);
    await Promise.all([first, second]);
    expect((await second).get(2)?.name).toBe('NET-2');
    await dir.resolve('c1', [1, 2]);
    expect(calls).toHaveLength(1);
    expect(dir.get('c1', 1)?.name).toBe('NET-1');
    // Roles are relative to the campaign, so another campaign asks for itself.
    await dir.resolve('c2', [1]);
    expect(calls.map((c) => c.campaignId)).toEqual(['c1', 'c2']);
    expect(dir.get('c3', 1)).toBeUndefined();
  });

  it('only asks for the ASNs it does not know yet', async () => {
    const { calls, load } = recorder();
    const dir = createAsnDirectory(load);
    await dir.resolve('c1', [1, 2]);
    await dir.resolve('c1', [2, 3, 1, 4]);
    expect(calls.map((c) => c.asns)).toEqual([[1, 2], [3, 4]]);
  });

  it('a failed call leaves its ASNs unknown without rejecting, and they are asked again next time', async () => {
    const { calls, load } = recorder(undefined, (n) => n === 1);
    const dir = createAsnDirectory(load);
    expect((await dir.resolve('c1', [1, 2])).size).toBe(0);
    expect((await dir.resolve('c1', [1, 2])).get(1)?.name).toBe('NET-1');
    expect(calls).toHaveLength(2);
  });

  it('asks again for null names, not sooner than the retry delay and a bounded number of times', async () => {
    let now = 0;
    let named = false;
    const { calls, load } = recorder((a) => (named && a === 7 ? 'LATE-NAME' : null));
    const dir = createAsnDirectory(load, () => now);
    await dir.resolve('c1', [7]);
    await dir.resolve('c1', [7]); // same view load: no second call
    expect(calls).toHaveLength(1);
    for (let i = 0; i < NULL_NAME_RETRIES + 2; i++) {
      now += RETRY_NULL_AFTER_MS;
      await dir.resolve('c1', [7]);
    }
    expect(calls).toHaveLength(1 + NULL_NAME_RETRIES);
    // A later name is kept; a null answer never replaces a known name.
    const d2 = createAsnDirectory(recorder((a) => (named ? `N${a}` : null)).load, () => now);
    await d2.resolve('c1', [8]);
    named = true;
    now += RETRY_NULL_AFTER_MS;
    expect((await d2.resolve('c1', [8])).get(8)?.name).toBe('N8');
  });

  it('drops values that are not ASNs', async () => {
    const { calls, load } = recorder();
    const dir = createAsnDirectory(load);
    await dir.resolve('c1', [1, -1, 1.5, Number.NaN, 2 ** 32]);
    expect(calls.map((c) => c.asns)).toEqual([[1]]);
    expect((await dir.resolve('c1', [])).size).toBe(0);
    expect(calls).toHaveLength(1);
  });

  it('labels "AS<n> name" where a name exists, with the hop name as fallback', () => {
    const known = new Map<number, AsnInfo>([
      [64500, { asn: 64500, name: 'REGION-NET', role: 'region' }],
      [64501, { asn: 64501, name: null, role: 'other' }],
    ]);
    const names = asnNamesFrom((a) => known.get(a));
    expect(names.label(64500)).toBe('AS64500 REGION-NET');
    expect(names.label(64501)).toBe('AS64501');
    expect(names.label(64501, 'Hop name')).toBe('AS64501 Hop name');
    expect(names.label(64502)).toBe('AS64502');
    expect(names.label(null)).toBe('Unknown AS');
    expect(names.role(64500)).toBe('region');
    expect(names.role(64502)).toBeNull();
  });

  it('path descriptions prefer directory names', () => {
    const hop = (ttl: number, asn: number, asnName: string | null) => ({ ttl, answered: true, address: `192.0.2.${ttl}`, hostname: null, asn, asnName, sent: 1, received: 1, lossPct: 0, rttBestMs: 1, rttAvgMs: 1, rttWorstMs: 1 });
    const text = describePaths([['h', { hops: [hop(1, 64501, 'Hop name'), hop(2, 64502, null)] } as never]], (a) => (a === 64502 ? 'DIR-NAME' : null));
    expect(text('h')).toBe('via AS64501 Hop name \u2192 AS64502 DIR-NAME');
  });
});

describe('role colours', () => {
  it('region ASN is ok; excluded and probe networks have their own colours; transit stays per ASN', () => {
    for (const t of Object.values(THEMES)) {
      expect(asnColour(t, 64500, 'region')).toBe(t.ok);
      expect(asnColour(t, 64511, 'excluded_source')).toBe(t.asnRoles.excluded_source);
      expect(asnColour(t, 64512, 'probe_network')).toBe(t.asnRoles.probe_network);
      expect(asnColour(t, null, 'other')).toBe(t.textMuted);
      const transit = TRANSIT_SLOTS.map((i) => t.paths[i]);
      // Transit colours never reuse a role colour.
      for (const c of transit) expect([t.ok, t.asnRoles.excluded_source, t.asnRoles.probe_network]).not.toContain(c);
      expect(asnColour(t, 64501, 'other')).toBe(asnColour(t, 64501, null));
      expect(transit).toContain(asnColour(t, 64501, 'other'));
    }
  });

  it('the Sankey colours by role and names networks', () => {
    const data = {
      prefix: '192.0.2.0/24',
      from: '2027-01-09T16:48:00Z',
      to: '2027-01-09T17:18:00Z',
      nodes: [
        { id: '0:64501', asn: 64501 },
        { id: '1:64511', asn: 64511 },
        { id: '1:64500', asn: 64500 },
      ],
      links: [
        { source: '0:64501', target: '1:64511', value: 1 },
        { source: '0:64501', target: '1:64500', value: 2 },
      ],
    } as unknown as api.AsPathsResponse;
    const info: Record<number, AsnInfo> = {
      64500: { asn: 64500, name: 'REGION-NET', role: 'region' },
      64501: { asn: 64501, name: 'PROBE-NET', role: 'probe_network' },
      64511: { asn: 64511, name: null, role: 'excluded_source' },
    };
    const t = THEMES.light;
    const opt = sankeyOption(data, t, 64500, asnNamesFrom((a) => info[a])) as unknown as {
      series: { data: { name: string; itemStyle: { color: string } }[]; label: { formatter: (p: { name: string }) => string } }[];
    };
    const colour = new Map(opt.series[0]!.data.map((n) => [n.name, n.itemStyle.color]));
    expect(colour.get('1:64500')).toBe(t.ok);
    expect(colour.get('0:64501')).toBe(t.asnRoles.probe_network);
    expect(colour.get('1:64511')).toBe(t.asnRoles.excluded_source);
    expect(opt.series[0]!.label.formatter({ name: '1:64500' })).toBe('AS64500 REGION-NET (region ASN)');
    expect(opt.series[0]!.label.formatter({ name: '1:64511' })).toBe('AS64511');
  });
});

describe('mesh path-shifted split', () => {
  const cell = (state: api.MeshCellState, onRegionAsn: boolean | null) => ({ state, onRegionAsn });
  it('splits path_shifted by the region-ASN flag and leaves other states alone', () => {
    expect(displayState(cell('path_shifted', true))).toBe('on_region_asn');
    expect(displayState(cell('path_shifted', false))).toBe('shifted_elsewhere');
    expect(displayState(cell('path_shifted', null))).toBe('shifted_pending');
    expect(displayState(cell('unchanged', true))).toBe('unchanged');
    expect(displayState(cell('degraded', false))).toBe('degraded');
    expect(displayState(undefined)).toBe('no_data');
    expect(STATE_META.on_region_asn.label).toBe('On new ASN');
    expect(STATE_META.shifted_elsewhere.label).toBe('Shifted elsewhere');
    expect(STATE_META.shifted_pending.label).toBe('Shifted, networks pending');
  });

  it('a shift whose networks are not known yet has its own calm, distinct display', () => {
    const pending = STATE_META.shifted_pending;
    const others = Object.entries(STATE_META).filter(([k]) => k !== 'shifted_pending');
    expect(others.map(([, m]) => m.glyph)).not.toContain(pending.glyph);
    expect(others.map(([, m]) => m.label)).not.toContain(pending.label);
    expect(pending.term).toBe('shiftedPending');
    expect(pending.description).not.toMatch(/worth a look/i);
    expect(STATE_META.shifted_elsewhere.description).not.toMatch(/not known/);
    for (const t of Object.values(THEMES)) {
      const c = t.states.shifted_pending;
      expect(contrast(c.ink, c.fill)).toBeGreaterThanOrEqual(4.5);
      for (const s of ['shifted_elsewhere', 'no_data', 'degraded', 'unreachable'] as const) expect(c.fill, s).not.toBe(t.states[s].fill);
    }
  });

  it('the mock server fills onRegionAsn from the latest sample path and serves the directory', async () => {
    const data = mockData();
    const server = createMockServer(data);
    const c = data.campaigns[0]!;
    const res = await server.handle({ method: 'GET', url: `/api/mesh?campaignId=${c.id}&at=2027-01-09T17:20:00Z` });
    const cells = (res.body as api.MeshResponse).cells;
    expect(cells.some((x) => x.state === 'path_shifted' && x.onRegionAsn === true)).toBe(true);
    expect(cells.filter((x) => x.state === 'learning').every((x) => x.onRegionAsn === null)).toBe(true);
    const region = data.regions.find((r) => r.campaignId === c.id)!;
    const asns = [region.asn, ...c.excludedSourceAsns, region.asn];
    const dir = await server.handle({ method: 'GET', url: `/api/asns?campaignId=${c.id}&asns=${asns.join(',')}` });
    const items = (dir.body as api.AsnListResponse).items;
    expect(items.map((i) => i.asn)).toEqual([...new Set(asns)]);
    expect(items[0]).toMatchObject({ role: 'region' });
    expect(items[0]!.name).toBeTruthy();
    if (c.excludedSourceAsns.length) expect(items[1]).toMatchObject({ role: 'excluded_source' });
    expect((await server.handle({ method: 'GET', url: `/api/asns?campaignId=nope&asns=1` })).status).toBe(400);
  });
});

describe('transit colours', () => {
  it('distinct transit ASNs in one view take distinct colours in order of first appearance', () => {
    for (const t of Object.values(THEMES)) {
      const colour = asnColourer(t, (a) => (a === 64500 ? 'region' : null));
      // These collide under asn % slots.
      const asns = TRANSIT_SLOTS.map((_, i) => 64501 + i * TRANSIT_SLOTS.length);
      expect(new Set(asns.map((a) => asnColour(t, a, null))).size).toBe(1);
      const got = asns.map(colour);
      expect(new Set(got).size).toBe(asns.length);
      expect(got).toEqual(TRANSIT_SLOTS.map((i) => t.paths[i]));
      // Stable for repeat calls; role colours unaffected; once slots run out, the per-ASN fallback.
      expect(asns.map(colour)).toEqual(got);
      expect(colour(64500)).toBe(t.ok);
      expect(colour(null)).toBe(t.textMuted);
      expect(colour(70000)).toBe(asnColour(t, 70000, null));
    }
  });

  it('timeline origin bands have their final colours before the directory answers', () => {
    const t = THEMES.light;
    const regionAsn = 64500;
    const excluded = 64511;
    const transits = [64501, 64506];
    const originAsns = [regionAsn, ...transits, excluded].sort((a, b) => a - b);
    const data = {
      from: '2027-01-09T16:00:00Z',
      to: '2027-01-09T18:00:00Z',
      window: { start: '2027-01-09T17:00:00Z', end: '2027-01-09T17:30:00Z' },
      bgpLane: { states: [{ polledAt: '2027-01-09T16:00:00Z', origins: originAsns.map((asn) => ({ asn, peerShare: 0.25 })) }], updateBuckets: [], gaps: [] },
      sourceLanes: [],
      events: [],
    } as unknown as api.TimelineResponse;
    const model = { prefixes: ['192.0.2.0/24'], originAsns, bgpEvents: [], lanes: [], labels: new Map() } as unknown as TimelineModel;
    const colours = (names?: ReturnType<typeof asnNamesFrom>) => {
      const opt = timelineOption(data, model, t, { regionAsn, excludedAsns: [excluded], names }) as unknown as { series: { id: string; lineStyle?: { color: string } }[] };
      return new Map(opt.series.filter((x) => x.id.startsWith('bgp-origin-')).map((x) => [Number(x.id.slice('bgp-origin-'.length)), x.lineStyle!.color]));
    };
    const before = colours();
    const after = colours(asnNamesFrom((asn) => ({ asn, name: `NET-${asn}`, role: asn === regionAsn ? 'region' : asn === excluded ? 'excluded_source' : 'other' })));
    expect([...after]).toEqual([...before]);
    expect(before.get(regionAsn)).toBe(t.ok);
    expect(before.get(excluded)).toBe(t.asnRoles.excluded_source);
    // 64501 and 64506 share a slot under asn % 5; here they differ.
    expect(before.get(transits[0]!)).not.toBe(before.get(transits[1]!));
  });
});

describe('ASN names in the views (mock server)', () => {
  const data = mockData();
  const campaignId = data.campaigns[0]!.id;
  const shift = data.events.find((e) => e.campaignId === campaignId && e.type === 'AS_PATH_SHIFT')!;
  const region = data.regions.find((r) => r.id === shift.regionId)!;
  const asnCalls = (server: { requests: { path: string; query: Record<string, string> }[] }) => server.requests.filter((r) => r.path === '/api/asns');

  it('the drill-down names networks with one directory call per view load, cached for the session', async () => {
    const { server } = await renderApp({ hash: hashOf('/drill', { campaign: campaignId, event: shift.id, prefix: data.watchedPrefixes[0]!.prefix }) });
    await screen.findByRole('region', { name: /^After/ });
    await waitFor(() => expect(asnCalls(server)).toHaveLength(1));
    const call = asnCalls(server)[0]!;
    expect(call.query.campaignId).toBe(campaignId);
    expect(call.query.asns!.split(',').length).toBe(new Set(call.query.asns!.split(',')).size);
    // Region ASN named in the hop blocks and tagged with its role.
    const after = screen.getByRole('region', { name: /^After/ });
    await waitFor(() => expect(within(after).getAllByText(new RegExp(`AS${region.asn} [^\\s(]+`)).length).toBeGreaterThan(0));
    expect(within(after).getAllByText('region ASN').length).toBeGreaterThan(0);

    // The Sankey tab asks only for ASNs this session has not named yet.
    fireEvent.click(screen.getByRole('tab', { name: 'AS_PATH Sankey' }));
    const links = await screen.findByRole('table', { name: 'AS_PATH links' });
    await waitFor(() => expect(within(links).getAllByText(new RegExp(`AS${region.asn} [^\\s(]+`)).length).toBeGreaterThan(0));
    const asked = asnCalls(server).flatMap((r) => r.query.asns!.split(','));
    expect(asked.length).toBe(new Set(asked).size);
    expect(asnCalls(server).length).toBeLessThanOrEqual(2);

    // Back to the hop paths: everything is cached, no new call.
    const before = asnCalls(server).length;
    fireEvent.click(screen.getByRole('tab', { name: 'Hop paths' }));
    await screen.findByRole('region', { name: /^After/ });
    await new Promise((r) => setTimeout(r, 20));
    expect(asnCalls(server)).toHaveLength(before);
  });

  it('the incident facts and the report name the region ASN', async () => {
    const incident = data.incidents.find((i) => i.campaignId === campaignId && i.summary)!;
    const { server } = await renderApp({ hash: hashOf(`/incidents/${encodeURIComponent(incident.id)}`, { campaign: campaignId }) });
    await screen.findByRole('heading', { name: 'Facts' });
    await waitFor(() => expect(asnCalls(server)).toHaveLength(1));
    const facts = screen.getByRole('heading', { name: 'Facts' }).closest('section')!;
    await waitFor(() => expect(within(facts).getAllByText(new RegExp(`AS${incident.summary!.region.asn} [^\\s(]+`)).length).toBeGreaterThan(0));
    cleanup();

    const report = await renderApp({ hash: hashOf('/report', { campaign: campaignId, wave: region.windowStart.slice(0, 10) }) });
    await screen.findByRole('table', { name: 'Prefixes' });
    await waitFor(() => expect(asnCalls(report.server)).toHaveLength(1));
    await waitFor(() => expect(screen.getByRole('heading', { name: new RegExp(`AS${region.asn} [^\\s(]+`) })).toBeTruthy());
  });

  it('the mesh shows "On new ASN" and "Shifted elsewhere" with legend, hover card and accessible names', async () => {
    const at = new Date(Date.parse(shift.occurredAt) + 15 * 60_000).toISOString();
    const statesOf = (table: HTMLElement) => new Set([...table.querySelectorAll('a[data-state]')].map((a) => a.getAttribute('data-state')));
    // As the fixtures are: the shifted pairs moved onto the region ASN.
    const first = await renderApp({ hash: hashOf('/mesh', { campaign: campaignId, at }) });
    expect(statesOf(await screen.findByRole('table', { name: /Mesh at/ })).has('on_region_asn')).toBe(true);
    first.unmount();
    // Move the region's ASN off its paths: the same shifted cells now read "Shifted elsewhere".
    const { server } = await renderApp({
      hash: hashOf('/mesh', { campaign: campaignId, at }),
      mutate: (d) => {
        const r = d.regions.find((x) => x.id === region.id)!;
        r.asn = Math.max(...d.regions.map((x) => x.asn)) + 1;
      },
    });
    const table = await screen.findByRole('table', { name: /Mesh at/ });
    const states = statesOf(table);
    expect(states.has('shifted_elsewhere')).toBe(true);
    expect(states.has('on_region_asn')).toBe(false);
    for (const a of table.querySelectorAll('a[data-state="on_region_asn"]')) expect(a.getAttribute('aria-label')).toMatch(/On new ASN/);
    for (const a of table.querySelectorAll('a[data-state="shifted_elsewhere"]')) expect(a.getAttribute('aria-label')).toMatch(/Shifted elsewhere/);
    // Legend explains both, each with a glossary tip.
    const legend = screen.getByText('What the cell states mean').closest('details')!;
    expect(within(legend).getByText('On new ASN')).toBeTruthy();
    expect(within(legend).getByText('Shifted elsewhere')).toBeTruthy();
    expect(within(legend).getByRole('button', { name: 'About On new ASN' })).toBeTruthy();
    // Hover card says whether the region ASN is on the path.
    const shifted = table.querySelector<HTMLElement>('a[data-state="on_region_asn"], a[data-state="shifted_elsewhere"]')!;
    fireEvent.mouseEnter(shifted);
    const card = await waitFor(() => {
      const c = document.querySelector('.cell-card');
      expect(c).not.toBeNull();
      return c!;
    });
    expect(card.textContent).toMatch(/Region ASN on path/);
    // The mesh itself does not call the directory.
    expect(asnCalls(server)).toHaveLength(0);
  });

  it('a shift whose hops have no networks yet reads "Shifted, networks pending", not "Shifted elsewhere"', async () => {
    const at = new Date(Date.parse(shift.occurredAt) + 15 * 60_000).toISOString();
    // Enrichment lagging: no hop has an ASN, so the API cannot say whether the region ASN is crossed.
    await renderApp({
      hash: hashOf('/mesh', { campaign: campaignId, at }),
      mutate: (d) => {
        for (const p of d.paths) for (const h of p.hops) h.asn = null;
      },
    });
    const table = await screen.findByRole('table', { name: /Mesh at/ });
    const states = new Set([...table.querySelectorAll('a[data-state]')].map((a) => a.getAttribute('data-state')));
    expect(states.has('shifted_pending')).toBe(true);
    expect(states.has('shifted_elsewhere')).toBe(false);
    expect(states.has('on_region_asn')).toBe(false);
    const pending = table.querySelector<HTMLElement>('a[data-state="shifted_pending"]')!;
    expect(pending.getAttribute('aria-label')).toMatch(/Shifted, networks pending/);
    const legend = screen.getByText('What the cell states mean').closest('details')!;
    expect(within(legend).getByText('Shifted, networks pending')).toBeTruthy();
    expect(within(legend).getByRole('button', { name: 'About Shifted, networks pending' })).toBeTruthy();
    fireEvent.mouseEnter(pending);
    const card = await waitFor(() => {
      const c = document.querySelector('.cell-card');
      expect(c).not.toBeNull();
      return c!;
    });
    expect(card.textContent).toMatch(/Shifted, networks pending/);
    expect(card.textContent).toMatch(/networks on this path are pending/);
  });
});
