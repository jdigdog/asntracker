import { fireEvent, screen, waitFor, within } from '@testing-library/preact';
import { describe, expect, it, vi } from 'vitest';
import { charts } from './fake-echarts';
import { hashOf, mockData, renderApp } from './helpers';

vi.mock('../src/charts/echarts', () => import('./fake-echarts'));

/*
 * Every fixture scenario renders in all three monitoring views against the mock server.
 */
const data = mockData();

describe.each(data.campaigns.map((c) => [c.id]))('scenario %s', (campaignId) => {
  const region = data.regions.find((r) => r.campaignId === campaignId && data.samples.some((s) => s.regionId === r.id))!;
  const sources = data.sources.filter((s) => s.campaignId === campaignId && s.fallbackFor === null);
  const shift = data.events.find((e) => e.campaignId === campaignId && e.type === 'AS_PATH_SHIFT')!;
  const range = { from: new Date(Date.parse(region.windowStart) - 3_600_000).toISOString(), to: new Date(Date.parse(region.windowEnd) + 3_600_000).toISOString() };

  it('mesh overview shows every source and target with labelled states', async () => {
    const at = new Date(Date.parse(shift.occurredAt) + 15 * 60_000).toISOString();
    await renderApp({ hash: hashOf('/mesh', { campaign: campaignId, at, ...range }) });
    const table = await screen.findByRole('table', { name: /Mesh at/ });
    const rows = within(table).getAllByRole('row');
    expect(rows).toHaveLength(1 + sources.length);
    const cells = table.querySelectorAll('td a[data-state]');
    expect(cells.length).toBe(sources.length * data.targets.filter((t) => t.campaignId === campaignId).length);
    // State is named in text for every cell, never colour alone.
    for (const c of cells) expect(c.getAttribute('aria-label')).toMatch(/Unchanged|On new ASN|Shifted elsewhere|Degraded|Unreachable|No data|Learning/);
    expect(table.querySelector('a[data-state="on_region_asn"], a[data-state="shifted_elsewhere"]')).not.toBeNull();
    expect(table.querySelector('a[data-state="learning"]')).not.toBeNull();
    // Scrubber shades each region window in range.
    await waitFor(() => expect(charts.length).toBeGreaterThan(0));
    const scrub = charts[0]!.option as { series: { markArea: { data: unknown[] } }[] };
    expect(scrub.series[0]!.markArea.data.length).toBeGreaterThan(0);
  });

  it('region timeline draws the BGP lane, one lane per source, paths and events', async () => {
    await renderApp({ hash: hashOf('/timeline', { campaign: campaignId, region: region.id, source: shift.sourceId!, target: shift.targetId!, ...range }) });
    await screen.findByRole('heading', { name: /Events \(\d+\)/ });
    await waitFor(() => expect(charts.some((c) => Array.isArray((c.option as { grid?: unknown[] }).grid))).toBe(true));
    const chart = charts.find((c) => Array.isArray((c.option as { grid?: unknown[] }).grid))!;
    const opt = chart.option as { grid: unknown[]; series: { id: string; markArea?: { data: { 0: { name?: string } }[] } }[] };
    const laneCount = new Set(data.samples.filter((s) => s.regionId === region.id).map((s) => `${s.sourceId}|${s.targetId}`)).size;
    expect(opt.grid).toHaveLength(2 + laneCount);
    expect(opt.series.some((s) => s.id.startsWith('bgp-origin-'))).toBe(true);
    expect(opt.series.some((s) => s.id === 'bgp-announcements')).toBe(true);
    // Every lane shades the window and names at least two distinct paths (a load-balanced band
    // names both of its paths, "P3/P4 load-balanced").
    const loss = opt.series.filter((s) => /^lane-\d+-loss$/.test(s.id));
    expect(loss).toHaveLength(laneCount);
    for (const l of loss) {
      const names = l.markArea!.data.map((d) => d[0].name ?? '');
      expect(new Set(names.flatMap((n) => n.match(/\bP\d+\b/g) ?? [])).size).toBeGreaterThanOrEqual(2);
    }
    expect(screen.getByRole('heading', { name: /Selected pair/ })).toBeTruthy();
    expect(screen.getAllByRole('row').length).toBeGreaterThan(data.events.filter((e) => e.regionId === region.id).length);
  });

  it('hop drill-down shows before and after paths in AS blocks with differences and the Sankey', async () => {
    await renderApp({ hash: hashOf('/drill', { campaign: campaignId, event: shift.id, prefix: data.watchedPrefixes[0]!.prefix }) });
    const before = await screen.findByRole('region', { name: /^Before/ });
    const after = screen.getByRole('region', { name: /^After/ });
    expect(within(after).getAllByText(/\+ Added/).length).toBeGreaterThan(0);
    expect(within(before).getAllByText(/Removed/).length).toBeGreaterThan(0);
    expect(within(after).getAllByText(/Unresolved segment/).length).toBeGreaterThan(0);
    expect(within(after).getAllByText(/not counted as loss/).length).toBeGreaterThan(0);
    // The path visualization draws the same hops as focusable nodes, marking added and removed ones.
    const graph = screen.getByRole('region', { name: /Path visualization/ });
    expect(within(graph).getAllByRole('img', { name: /Only in the path after \(added\)/ }).length).toBeGreaterThan(0);
    expect(within(graph).getAllByRole('img', { name: /Only in the path before \(removed\)/ }).length).toBeGreaterThan(0);
    expect(within(graph).getByRole('list', { name: 'Networks on these paths' })).toBeTruthy();
    // One tab stop for the whole graph; arrow keys move along it.
    const nodes = within(graph).getAllByRole('img');
    expect(nodes.filter((n) => n.getAttribute('tabindex') === '0')).toHaveLength(1);
    fireEvent.keyDown(nodes[0]!, { key: 'ArrowRight' });
    expect(nodes.filter((n) => n.getAttribute('tabindex') === '0')).toHaveLength(1);
    expect(nodes[0]!.getAttribute('tabindex')).toBe('-1');
    fireEvent.click(screen.getByRole('tab', { name: 'AS_PATH Sankey' }));
    const links = await screen.findByRole('table', { name: 'AS_PATH links' });
    expect(within(links).getAllByRole('row').length).toBeGreaterThan(1);
    expect(within(links).getAllByText('region ASN').length).toBeGreaterThan(0);
  });

  it('incident list and detail show narrative when present and facts always', async () => {
    await renderApp({ hash: hashOf('/incidents', { campaign: campaignId }) });
    const list = await screen.findByRole('list', { name: /newest first/ });
    const items = within(list).getAllByRole('article');
    expect(items).toHaveLength(data.incidents.filter((i) => i.campaignId === campaignId).length);
    // Newest first.
    const headings = items.map((a) => a.querySelector('h2 a')!.textContent!);
    expect([...headings].sort().reverse()).toEqual(headings);
    expect(within(list).getAllByText(/Mock narrative/).length).toBe(1);
    expect(within(list).getAllByText('Peak loss')).toHaveLength(items.length);
    const oldest = items[items.length - 1]!.querySelector('h2 a') as HTMLAnchorElement;
    window.location.hash = oldest.getAttribute('href')!;
    await screen.findByRole('heading', { name: 'Facts' });
    expect(screen.getByText(/Mock narrative/)).toBeTruthy();
    const drill = screen.getAllByRole('link', { name: 'Hop paths' });
    expect(drill.length).toBeGreaterThan(0);
    expect(drill[0]!.getAttribute('href')).toMatch(/^#\/drill\?/);
  });

  it('post-window report lists flip and visibility times per prefix and impacted sources', async () => {
    await renderApp({ hash: hashOf('/report', { campaign: campaignId, wave: region.windowStart.slice(0, 10) }) });
    const prefixes = await screen.findByRole('table', { name: 'Prefixes' });
    expect(within(prefixes).getByText(data.watchedPrefixes[0]!.prefix)).toBeTruthy();
    expect(within(prefixes).queryByText('not yet seen')).toBeNull();
    const impacted = screen.getByRole('table', { name: 'Impacted sources' });
    expect(within(impacted).getAllByRole('row').length).toBeGreaterThan(1);
    expect(screen.getByRole('button', { name: 'Print' })).toBeTruthy();
  });
});
