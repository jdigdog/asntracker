import { screen, waitFor } from '@testing-library/preact';
import { describe, expect, it, vi } from 'vitest';
import type { MockData } from '../mock/dataset';
import { hashOf, mockData, renderApp, type RenderOptions } from './helpers';

vi.mock('../src/charts/echarts', () => import('./fake-echarts'));

/*
 * Loading, empty, error and learning states for every view. Each case renders a view against
 * the mock server with one change and expects the matching state element.
 */

const base = mockData();
const campaign = base.campaigns[0]!.id;
const region = base.regions.find((r) => base.samples.some((s) => s.regionId === r.id))!;
const laterRegion = base.regions.find((r) => r.windowStart > base.now)!;
const event = base.events.find((e) => e.type === 'AS_PATH_SHIFT')!;
const incident = base.incidents[0]!;
const win = { from: new Date(Date.parse(region.windowStart) - 3_600_000).toISOString(), to: new Date(Date.parse(region.windowEnd) + 3_600_000).toISOString() };
const never = () => new Promise<never>(() => undefined);
const fail500 = () => ({ status: 500, body: { error: { code: 'internal', message: 'boom' } } });
const allLearning = (d: MockData) => d.targets.forEach((t) => (t.state = 'learning'));

interface Case {
  view: string;
  hash: string;
  /** The API route the view depends on (for loading and error). */
  route: string;
  empty: RenderOptions & { hash?: string };
  learning: RenderOptions & { hash?: string };
}

const cases: Case[] = [
  {
    view: 'mesh',
    hash: hashOf('/mesh', { campaign, ...win }),
    route: 'GET /api/mesh',
    empty: { mutate: (d) => (d.targets = []) },
    learning: { mutate: allLearning },
  },
  {
    view: 'timeline',
    hash: hashOf('/timeline', { campaign, region: region.id, ...win }),
    route: `GET /api/regions/${encodeURIComponent(region.id)}/timeline`,
    empty: { hash: hashOf('/timeline', { campaign, region: region.id, from: '2026-12-01T00:00:00Z', to: '2026-12-02T00:00:00Z' }) },
    learning: { mutate: allLearning },
  },
  {
    view: 'drill-down',
    hash: hashOf('/drill', { campaign, event: event.id }),
    route: `GET /api/events/${encodeURIComponent(event.id)}/paths`,
    empty: { hash: hashOf('/drill', { campaign }) },
    learning: { mutate: (d) => d.paths.forEach((p) => (p.enrichedAt = null)) },
  },
  {
    view: 'incident list',
    hash: hashOf('/incidents', { campaign }),
    route: 'GET /api/incidents',
    empty: { mutate: (d) => (d.incidents = []) },
    learning: { mutate: (d) => ((d.incidents = []), (d.now = '2027-01-01T00:00:00Z')) },
  },
  {
    view: 'incident detail',
    hash: hashOf(`/incidents/${encodeURIComponent(incident.id)}`, { campaign }),
    route: `GET /api/incidents/${encodeURIComponent(incident.id)}`,
    empty: { mutate: (d) => d.events.forEach((e) => (e.incidentId = null)) },
    learning: { mutate: (d) => ((d.incidents[0]!.status = 'open'), (d.incidents[0]!.summary = null), (d.incidents[0]!.closedAt = null)) },
  },
  {
    view: 'report',
    hash: hashOf('/report', { campaign, wave: region.windowStart.slice(0, 10) }),
    route: `GET /api/regions/${encodeURIComponent(region.id)}/report`,
    empty: { mutate: (d) => (d.regions = []) },
    learning: { hash: hashOf('/report', { campaign, wave: laterRegion.windowStart.slice(0, 10) }) },
  },
  {
    view: 'admin list',
    hash: '#/admin/targets',
    route: 'GET /api/admin/targets',
    empty: { mutate: (d) => (d.targets = []) },
    learning: { mutate: allLearning },
  },
];

const stateEl = async (kind: string) => waitFor(() => {
  const el = document.querySelector(`main [data-state="${kind}"]`);
  expect(el, `no ${kind} state`).not.toBeNull();
  return el!;
});

describe.each(cases)('$view', (c) => {
  it('loading', async () => {
    await renderApp({ hash: c.hash, overrides: { [c.route]: never } });
    const el = await stateEl('loading');
    expect(el.getAttribute('role')).toBe('status');
  });

  it('error', async () => {
    await renderApp({ hash: c.hash, overrides: { [c.route]: fail500 } });
    const el = await stateEl('error');
    expect(el.getAttribute('role')).toBe('alert');
    expect(el.textContent).toMatch(/boom/);
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
  });

  it('empty', async () => {
    const { hash, ...rest } = c.empty;
    await renderApp({ hash: hash ?? c.hash, ...rest });
    if (c.view === 'incident detail') {
      await screen.findByText('No events recorded.');
      return;
    }
    if (c.view === 'admin list') {
      await stateEl('empty');
      return;
    }
    await stateEl('empty');
  });

  it('learning', async () => {
    const { hash, ...rest } = c.learning;
    await renderApp({ hash: hash ?? c.hash, ...rest });
    if (c.view === 'admin list') {
      // Learning rows are tagged in the list; the item page shows the learning state.
      await screen.findByRole('table', { name: 'Targets' });
      expect(screen.getAllByText(/learning/).length).toBeGreaterThan(0);
      return;
    }
    await stateEl('learning');
  });
});
