import { fireEvent, screen, waitFor } from '@testing-library/preact';
import axe from 'axe-core';
import { describe, expect, it, vi } from 'vitest';
import { contrast } from '../src/theme/contrast';
import { CELL_STATES, THEMES } from '../src/theme/tokens';
import { extraModule, hashOf, mockData, renderApp } from './helpers';

vi.mock('../src/charts/echarts', () => import('./fake-echarts'));

/*
 * Accessibility: axe-core on every view (WCAG 2.1 A and AA rules; colour contrast is checked
 * on the theme tokens below because the DOM test environment does not compute colours),
 * keyboard operation, and state never shown by colour alone.
 */

const data = mockData();
const campaign = data.campaigns[0]!.id;
const region = data.regions.find((r) => data.samples.some((s) => s.regionId === r.id))!;
const event = data.events.find((e) => e.type === 'AS_PATH_SHIFT')!;
const win = { from: new Date(Date.parse(region.windowStart) - 3_600_000).toISOString(), to: new Date(Date.parse(region.windowEnd) + 3_600_000).toISOString() };

async function audit() {
  const result = await axe.run(document.body, {
    runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] },
    rules: { 'color-contrast': { enabled: false } },
  });
  return result.violations.map((v) => `${v.id}: ${v.help} (${v.nodes.map((n) => n.target.join(' ')).join(', ')})`);
}

const pages: [string, string, () => Promise<unknown>][] = [
  ['mesh', hashOf('/mesh', { campaign, at: '2027-01-09T17:20:00Z', ...win }), () => screen.findByRole('table', { name: /Mesh at/ })],
  ['timeline', hashOf('/timeline', { campaign, region: region.id, source: event.sourceId!, ...win }), () => screen.findByRole('heading', { name: /Events/ })],
  ['drill-down hops', hashOf('/drill', { campaign, event: event.id }), () => screen.findByRole('region', { name: /^After/ }).then(() => screen.findAllByText('region ASN'))],
  // Ready once the ASN directory has answered (role tags and the role colour key are drawn).
  ['drill-down sankey', hashOf('/drill', { campaign, event: event.id, tab: 'sankey', prefix: data.watchedPrefixes[0]!.prefix }), () => screen.findByRole('list', { name: 'Network colours by role' })],
  ['incidents', hashOf('/incidents', { campaign }), () => screen.findByRole('list', { name: /newest first/ })],
  ['announcements', hashOf('/announcements', { campaign }), () => screen.findByRole('heading', { name: /Region ASNs|Other region ASNs/ })],
  ['incident', hashOf(`/incidents/${encodeURIComponent(data.incidents[0]!.id)}`, { campaign }), () => screen.findByRole('heading', { name: 'Facts' })],
  ['report', hashOf('/report', { campaign, wave: region.windowStart.slice(0, 10) }), () => screen.findByRole('table', { name: 'Prefixes' })],
  ['admin list', '#/admin/targets', () => screen.findByRole('table', { name: 'Targets' })],
  ['admin form', `#/admin/targets/${encodeURIComponent(data.targets[0]!.id)}`, () => screen.findByRole('button', { name: 'Run test' })],
  ['admin new resource', '#/admin/maintenance-notes/new', () => screen.findByRole('button', { name: 'Create' })],
  ['admin new target', '#/admin/targets/new', () => screen.findByRole('button', { name: 'Create' })],
  ['audit log', '#/admin/audit-log', () => screen.findByRole('table', { name: /Audit entries/ })],
];

describe('axe-core finds no WCAG 2.1 AA violations', () => {
  it('the audit catches planted violations (harness check)', async () => {
    await renderApp({ hash: '#/incidents' });
    const bad = document.createElement('div');
    bad.innerHTML = '<img src="x.png"><button></button><input type="text">';
    document.querySelector('main')!.appendChild(bad);
    const found = (await audit()).join(' ');
    expect(found).toMatch(/image-alt/);
    expect(found).toMatch(/button-name/);
    expect(found).toMatch(/label/);
  });

  it.each(pages)('%s', async (_name, hash, ready) => {
    await renderApp({ hash, extraModules: [extraModule()] });
    await ready();
    expect(await audit()).toEqual([]);
  });

  it('admin form: override box after a refusal, and a stored override reason', async () => {
    const { server } = await renderApp({ hash: '#/admin/targets/new' });
    await screen.findByRole('heading', { name: 'New target' });
    fireEvent.input(screen.getByLabelText(/^Hostname or IP/), { target: { value: '198.51.100.20' } });
    fireEvent.change(screen.getByLabelText(/^Region/), { target: { value: server.data.regions[0]!.id } });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    await screen.findByLabelText(/^Override reason/);
    expect(await audit()).toEqual([]);
  });

  it('admin form: a target with a stored override reason', async () => {
    await renderApp({
      hash: `#/admin/targets/${encodeURIComponent(data.targets[0]!.id)}`,
      mutate: (d) => {
        d.targets[0] = { ...d.targets[0]!, overrideReason: 'Lab host' };
      },
    });
    await screen.findByLabelText(/^Override reason/);
    expect(await audit()).toEqual([]);
  });
});

describe('keyboard', () => {
  it('the mesh grid moves focus with the arrow keys and has one tab stop', async () => {
    await renderApp({ hash: hashOf('/mesh', { campaign, ...win }) });
    const table = await screen.findByRole('table', { name: /Mesh at/ });
    const cells = [...table.querySelectorAll<HTMLAnchorElement>('a[data-row]')];
    expect(cells.filter((c) => c.tabIndex === 0)).toHaveLength(1);
    cells[0]!.focus();
    fireEvent.keyDown(cells[0]!, { key: 'ArrowRight' });
    expect(document.activeElement?.getAttribute('data-col')).toBe('1');
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    expect(document.activeElement?.getAttribute('data-row')).toBe('1');
    fireEvent.keyDown(document.activeElement!, { key: 'Home' });
    expect(document.activeElement?.getAttribute('data-col')).toBe('0');
    expect(cells.filter((c) => c.tabIndex === 0)).toHaveLength(1);
  });

  it('drill-down tabs follow the ARIA tabs pattern', async () => {
    await renderApp({ hash: hashOf('/drill', { campaign, event: event.id }) });
    const hops = await screen.findByRole('tab', { name: 'Hop paths' });
    expect(hops.getAttribute('aria-selected')).toBe('true');
    hops.focus();
    fireEvent.keyDown(hops, { key: 'ArrowRight' });
    await waitFor(() => expect(screen.getByRole('tab', { name: 'AS_PATH Sankey' }).getAttribute('aria-selected')).toBe('true'));
    expect(screen.getByRole('tabpanel').getAttribute('aria-labelledby')).toBe('tab-sankey');
  });

  it('a skip link leads to the main content', async () => {
    await renderApp({ hash: '#/incidents' });
    const skip = screen.getByRole('link', { name: 'Skip to content' });
    fireEvent.click(skip);
    expect(document.activeElement?.id).toBe('main');
  });

  it('every interactive element in the shell is a native control', async () => {
    await renderApp({ hash: '#/mesh' });
    expect(document.querySelectorAll('[onclick]:not(a):not(button)')).toHaveLength(0);
  });
});

describe('contrast (WCAG AA) in both themes', () => {
  for (const t of Object.values(THEMES)) {
    it(`${t.name}: text`, () => {
      for (const bg of [t.bg, t.surface, t.surfaceAlt]) {
        expect(contrast(t.text, bg)).toBeGreaterThanOrEqual(4.5);
        expect(contrast(t.textMuted, bg)).toBeGreaterThanOrEqual(4.5);
        expect(contrast(t.link, bg)).toBeGreaterThanOrEqual(4.5);
        expect(contrast(t.danger, bg)).toBeGreaterThanOrEqual(4.5);
      }
      expect(contrast(t.accentInk, t.accent)).toBeGreaterThanOrEqual(4.5);
      for (const p of [t.added, t.removed, t.changed]) expect(contrast(p.ink, p.fill)).toBeGreaterThanOrEqual(4.5);
    });
    it(`${t.name}: state glyphs and labels on their fill`, () => {
      for (const s of CELL_STATES) expect(contrast(t.states[s].ink, t.states[s].fill), s).toBeGreaterThanOrEqual(4.5);
    });
    it(`${t.name}: non-text graphics (paths, borders, focus)`, () => {
      for (const c of t.paths) expect(contrast(c, t.surface), c).toBeGreaterThanOrEqual(3);
      expect(contrast(t.border, t.surface)).toBeGreaterThanOrEqual(3);
      expect(contrast(t.focus, t.surface)).toBeGreaterThanOrEqual(3);
      expect(contrast(t.loss, t.surface)).toBeGreaterThanOrEqual(3);
      expect(new Set(t.paths).size).toBe(t.paths.length);
      // Network role colours (Sankey, path graph, origin bands) are graphics too.
      for (const c of [t.ok, ...Object.values(t.asnRoles)]) expect(contrast(c, t.surface), c).toBeGreaterThanOrEqual(3);
    });
  }
});

describe('state is never colour alone', () => {
  it('every mesh state has a distinct glyph and label', async () => {
    const { STATE_META } = await import('../src/theme/tokens');
    const glyphs = CELL_STATES.map((s) => STATE_META[s].glyph);
    const labels = CELL_STATES.map((s) => STATE_META[s].label);
    expect(new Set(glyphs).size).toBe(CELL_STATES.length);
    expect(new Set(labels).size).toBe(CELL_STATES.length);
  });

  it('timeline event markers differ by shape and text, paths by label', async () => {
    const { EVENT_MARK } = await import('../src/views/timeline/model');
    const shorts = Object.values(EVENT_MARK).map((m) => m.short);
    expect(new Set(shorts).size).toBe(shorts.length);
  });
});
