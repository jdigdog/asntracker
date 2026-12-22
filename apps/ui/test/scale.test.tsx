import { screen, waitFor } from '@testing-library/preact';
import { describe, expect, it, vi } from 'vitest';
import { charts } from './fake-echarts';
import { hashOf, mockData, renderApp } from './helpers';

vi.mock('../src/charts/echarts', () => import('./fake-echarts'));

const data = mockData();
const campaign = data.campaigns[0]!.id;
const region = data.regions.find((r) => data.samples.some((s) => s.regionId === r.id))!;

describe('charts request the visible range and resolution, never full history', () => {
  it('the timeline asks for the selected range at the chosen resolution, and zooming narrows it', async () => {
    const from = '2027-01-08T18:00:00Z';
    const to = '2027-01-09T18:00:00Z';
    const { server } = await renderApp({ hash: hashOf('/timeline', { campaign, region: region.id, from, to }) });
    await screen.findByRole('heading', { name: /Events/ });
    const reqs = server.requests.filter((r) => r.path.endsWith('/timeline'));
    expect(reqs).toHaveLength(1);
    expect(reqs[0]!.query).toEqual({ from, to, resolution: 'raw' });

    // Names arrive from one ASN directory call and redraw the chart; zoom after that settles.
    await waitFor(() => expect(server.requests.filter((r) => r.path === '/api/asns')).toHaveLength(1), { timeout: 3000 });
    await new Promise((r) => setTimeout(r, 50));

    // A zoom gesture loads only the zoomed range.
    const chart = await waitFor(() => {
      const c = charts.find((x) => Array.isArray((x.option as { grid?: unknown[] }).grid));
      expect(c).toBeDefined();
      return c!;
    });
    chart.option = { ...chart.option, dataZoom: [{ startValue: Date.parse('2027-01-09T17:00:00Z'), endValue: Date.parse('2027-01-09T17:30:00Z') }] };
    chart.fire('datazoom', {});
    await waitFor(() => expect(server.requests.filter((r) => r.path.endsWith('/timeline'))).toHaveLength(2), { timeout: 3000 });
    expect(server.requests.filter((r) => r.path.endsWith('/timeline'))[1]!.query).toEqual({ from: '2027-01-09T17:00:00Z', to: '2027-01-09T17:30:00Z', resolution: 'raw' });
  });

  it('a week-long range is requested at 5 minute resolution', async () => {
    const { server } = await renderApp({ hash: hashOf('/timeline', { campaign, region: region.id, from: '2027-01-03T00:00:00Z', to: '2027-01-10T00:00:00Z' }) });
    await screen.findByRole('heading', { name: /Events/ });
    expect(server.requests.find((r) => r.path.endsWith('/timeline'))!.query.resolution).toBe('5m');
  });

  it('the mesh asks for one instant only', async () => {
    const { server } = await renderApp({ hash: hashOf('/mesh', { campaign, at: '2027-01-09T17:20:00Z' }) });
    await screen.findByRole('table', { name: /Mesh at/ });
    const mesh = server.requests.filter((r) => r.path === '/api/mesh');
    expect(mesh.every((r) => typeof r.query.at === 'string')).toBe(true);
  });

  // The cap is api.max_range_hours, a setting viewers cannot read, so the UI does not check it
  // before sending; the server's range_too_large answer is shown with its fix, and not retried.
  it('a range over the API cap shows the server refusal and is not retried', async () => {
    const { server } = await renderApp({ hash: hashOf('/timeline', { campaign, region: region.id, from: '2027-01-01T00:00:00Z', to: '2027-01-09T18:00:00Z' }) });
    await screen.findByRole('alert');
    expect(screen.getByRole('alert').textContent).toMatch(/shorter time range/);
    expect(server.requests.filter((r) => r.path.endsWith('/timeline')).length).toBeLessThanOrEqual(1);
  });
});
