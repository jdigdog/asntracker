import { fireEvent, screen, waitFor, within } from '@testing-library/preact';
import { describe, expect, it, vi } from 'vitest';
import { extraModule, hashOf, renderApp } from './helpers';

vi.mock('../src/charts/echarts', () => import('./fake-echarts'));

const input = (label: RegExp | string) => screen.getByLabelText(label) as HTMLInputElement;
const type = (el: HTMLElement, value: string) => fireEvent.input(el, { target: { value } });
const pick = (el: HTMLElement, value: string) => fireEvent.change(el, { target: { value } });

describe('admin screens', () => {
  it('a new admin resource appears with list and form without UI code changes', async () => {
    const { server } = await renderApp({ hash: '#/admin', extraModules: [extraModule()] });
    const nav = await screen.findByRole('navigation', { name: 'Admin' });
    const link = within(nav).getByRole('link', { name: 'Maintenance notes' });
    window.location.hash = link.getAttribute('href')!;

    const table = await screen.findByRole('table', { name: 'Maintenance notes' });
    // Columns are the listed fields.
    expect(within(table).getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['Title', 'Region', 'Severity', 'Expected minutes', 'Active', 'Open']);
    expect(within(table).getByText('Upstream maintenance')).toBeTruthy();

    // Create a row through the generated form.
    window.location.hash = '#/admin/maintenance-notes/new';
    await screen.findByRole('heading', { name: 'New maintenance note' });
    type(input(/^Title/), 'Transit change');
    pick(input(/^Region/), server.data.regions[0]!.id);
    pick(input(/^Severity/), 'high');
    type(input(/^Expected minutes/), '45');
    expect(screen.getByText('Shown to operators.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(server.data.resources['maintenance-notes']).toHaveLength(2));
    expect(server.data.resources['maintenance-notes']![1]).toMatchObject({ title: 'Transit change', severity: 'high', minutes: 45, active: true, regionId: server.data.regions[0]!.id });
    expect(server.data.audit[0]).toMatchObject({ action: 'create', resource: 'maintenance-notes' });
  });

  it('targets: test button polls for results', async () => {
    const { server } = await renderApp({ hash: '#/admin/targets' });
    const target = server.data.targets.find((t) => t.state === 'active')!;
    await screen.findByRole('table', { name: 'Targets' });
    window.location.hash = hashOf(`/admin/targets/${encodeURIComponent(target.id)}`);
    const run = await screen.findByRole('button', { name: 'Run test' });
    fireEvent.click(run);
    const results = await screen.findByRole('table', { name: 'Test results' }, { timeout: 5000 });
    expect(within(results).getAllByText(/reached/).length).toBeGreaterThan(0);
    expect(server.requests.some((r) => r.method === 'POST' && r.path.endsWith('/test'))).toBe(true);
    expect(server.requests.filter((r) => r.method === 'GET' && /\/test\/req-/.test(r.path)).length).toBeGreaterThanOrEqual(2);
  });

  it('targets: an address outside the published ranges needs an override with a reason', async () => {
    const { server } = await renderApp({ hash: '#/admin/targets/new' });
    await screen.findByRole('heading', { name: 'New target' });
    type(input(/^Hostname or IP/), '198.51.100.20');
    pick(input(/^Region/), server.data.regions[0]!.id);
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toMatch(/outside published ranges/);
    const reason = await screen.findByLabelText(/Reason/);
    fireEvent.click(screen.getByRole('button', { name: 'Create with override' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/at least 3 characters/);
    type(reason, 'Lab host used for the dry run');
    fireEvent.click(screen.getByRole('button', { name: 'Create with override' }));
    await waitFor(() => expect(server.data.targets.some((t) => t.host === '198.51.100.20')).toBe(true));
    const created = server.data.targets.find((t) => t.host === '198.51.100.20')!;
    expect(created).toMatchObject({ overrideReason: 'Lab host used for the dry run', state: 'learning' });
    expect(server.data.audit[0]).toMatchObject({ action: 'create', reason: 'Lab host used for the dry run' });
    await screen.findByText(/its baseline is being learned/);
  });

  it('audit log lists writes newest first and filters by action', async () => {
    const { server } = await renderApp({ hash: '#/admin/audit-log' });
    await server.handle({ method: 'PATCH', url: `/api/admin/targets/${encodeURIComponent(server.data.targets[0]!.id)}`, body: { label: 'Renamed' } });
    window.location.hash = '#/admin/audit-log?x=1';
    const table = await screen.findByRole('table', { name: /Audit entries/ });
    await waitFor(() => expect(within(table).getAllByRole('row')).toHaveLength(3));
    expect(within(table).getAllByRole('row')[1]!.textContent).toMatch(/update/);
    expect(within(table).getByText(/fields?: .*label/)).toBeTruthy();
    pick(screen.getByLabelText('Action'), 'import');
    fireEvent.submit(screen.getByRole('search', { name: 'Filter the audit log' }));
    await waitFor(() => expect(within(screen.getByRole('table', { name: /Audit entries/ })).getAllByRole('row')).toHaveLength(2));
    expect(server.requests.some((r) => r.path === '/api/admin/audit-log' && r.query.action === 'import')).toBe(true);
  });

  it('admin navigation is hidden for viewers and admin routes are refused', async () => {
    const { server } = await renderApp({ role: 'viewer', hash: '#/mesh' });
    const views = screen.getByRole('navigation', { name: 'Views' });
    expect(within(views).queryByRole('link', { name: 'Admin' })).toBeNull();
    window.location.hash = '#/admin/targets';
    await screen.findByText('Admin access required');
    expect(server.requests.some((r) => r.path.startsWith('/api/admin'))).toBe(false);
  });

  it('admin navigation is shown for admins', async () => {
    await renderApp({ hash: '#/mesh' });
    const views = screen.getByRole('navigation', { name: 'Views' });
    expect(within(views).getByRole('link', { name: 'Admin' })).toBeTruthy();
  });
});
