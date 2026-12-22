import { fireEvent, screen, within } from '@testing-library/preact';
import { describe, expect, it, vi } from 'vitest';
import { hashOf, mockData, renderApp } from './helpers';

vi.mock('../src/charts/echarts', () => import('./fake-echarts'));

/** Follows a link the way a browser would (hash links change location.hash). */
function click(link: HTMLElement) {
  fireEvent.click(link);
  window.location.hash = link.getAttribute('href')!;
}

describe('a path change is findable in two clicks from the mesh overview', () => {
  const data = mockData();
  it.each(data.campaigns.map((c) => [c.id]))('scenario %s', async (campaignId) => {
    const shift = data.events.find((e) => e.campaignId === campaignId && e.type === 'AS_PATH_SHIFT')!;
    const at = new Date(Date.parse(shift.occurredAt) + 10 * 60_000).toISOString();
    const from = new Date(Date.parse(at) - 6 * 3_600_000).toISOString();
    const { server } = await renderApp({ hash: hashOf('/mesh', { campaign: campaignId, at, from, to: at }) });

    const table = await screen.findByRole('table', { name: /Mesh at/ });
    // A shifted cell reads "On new ASN" or "Shifted elsewhere" (split by the region-ASN flag).
    const shifted = table.querySelector<HTMLAnchorElement>('a[data-state="on_region_asn"], a[data-state="shifted_elsewhere"]')!;
    expect(shifted.getAttribute('aria-label')).toMatch(/On new ASN|Shifted elsewhere/);

    // Click 1: the cell opens the pair in the region timeline.
    click(shifted);
    const callout = await screen.findByRole('region', { name: /Selected pair/ });
    const open = within(callout).getByRole('link', { name: 'Open hop drill-down' });
    // The timeline takes names from the mesh the shell already read; no second mesh request.
    expect(server.requests.filter((r) => r.path === '/api/mesh')).toHaveLength(1);

    // Click 2: the latest path change of that pair, before and after.
    click(open);
    await screen.findByRole('region', { name: /^Before/ });
    expect(screen.getByRole('region', { name: /^After/ })).toBeTruthy();
    expect(screen.getByText(/AS path shift at/)).toBeTruthy();
    expect(screen.getAllByText(/\+ Added/).length).toBeGreaterThan(0);
  });
});
