import { fireEvent, screen, waitFor, within } from '@testing-library/preact';
import { describe, expect, it, vi } from 'vitest';
import type { MockServer } from '../mock/server';
import { MAX_EMPTY_PAGES } from '../src/views/admin/AuditLog';
import { extraModule, hashOf, renderApp } from './helpers';

vi.mock('../src/charts/echarts', () => import('./fake-echarts'));

const input = (label: RegExp | string) => screen.getByLabelText(label) as HTMLInputElement;
const type = (el: HTMLElement, value: string) => fireEvent.input(el, { target: { value } });
const pick = (el: HTMLElement, value: string) => fireEvent.change(el, { target: { value } });
const setting = (key: string, value: number) => (data: MockServer['data']) => {
  data.settings.find((s) => s.key === key)!.value = value;
};
/** Answers through the mock, but fails requests whose URL matches `when` while `fail.on` is set. */
function flaky(get: () => MockServer, when: RegExp, fail: { on: boolean }) {
  return async (url: string) => {
    if (fail.on && when.test(url)) return { status: 503, body: { error: { code: 'unavailable', message: 'try again' } } };
    const r = await get().handle({ method: 'GET', url });
    return r;
  };
}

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
    const reason = await screen.findByLabelText(/^Override reason/);
    // The resource's own help text for the field is shown in the override box.
    expect(screen.getByText(/Required when the host's address lies outside/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Create with override' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/at least 3 characters/);
    type(reason, 'Lab host used for the dry run');
    fireEvent.click(screen.getByRole('button', { name: 'Create with override' }));
    await waitFor(() => expect(server.data.targets.some((t) => t.host === '198.51.100.20')).toBe(true));
    const created = server.data.targets.find((t) => t.host === '198.51.100.20')!;
    expect(created).toMatchObject({ overrideReason: 'Lab host used for the dry run', state: 'learning' });
    expect(server.data.audit[0]).toMatchObject({ action: 'create', reason: 'Lab host used for the dry run' });
    // Sent once, flat, under the field's own name (as the real handler reads it); probeType left
    // to the server, which fills it from the campaign's default probe.
    const posts = server.requests.filter((r) => r.method === 'POST' && r.path === '/api/admin/targets');
    const body = posts[posts.length - 1]!.body as Record<string, unknown>;
    expect(body).toMatchObject({ host: '198.51.100.20', overrideReason: 'Lab host used for the dry run' });
    expect(body).not.toHaveProperty('override');
    expect(body).not.toHaveProperty('probeType');
    expect(created.probeType).toBe(server.data.campaigns[0]!.defaultProbe.type);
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

  it('targets: probe is filled by the server, so create does not ask for it', async () => {
    await renderApp({ hash: '#/admin/targets/new' });
    await screen.findByRole('heading', { name: 'New target' });
    const probe = input(/^Probe/) as unknown as HTMLSelectElement;
    expect(probe.required).toBe(false);
    expect(within(probe).getByRole('option', { name: '(server default)' })).toBeTruthy();
    expect(screen.getByText("Defaults to the campaign's default probe.", { selector: '#f-probeType-help' })).toBeTruthy();
    // The override reason is not an ordinary field; it lives in the override box.
    expect(screen.queryByLabelText(/^Override reason/)).toBeNull();
  });

  it('targets: an existing override reason is shown and edited in the override box, sent flat', async () => {
    const { server } = await renderApp({
      hash: '#/admin/targets',
      mutate: (d) => {
        d.targets[0] = { ...d.targets[0]!, overrideReason: 'Old lab reason' };
      },
    });
    const target = server.data.targets[0]!;
    await screen.findByRole('table', { name: 'Targets' });
    window.location.hash = hashOf(`/admin/targets/${encodeURIComponent(target.id)}`);
    const reason = (await screen.findByLabelText(/^Override reason/)) as HTMLTextAreaElement;
    expect(reason.value).toBe('Old lab reason');
    type(reason, 'New lab reason');
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await screen.findByText(/Saved/);
    const patch = server.requests.find((r) => r.method === 'PATCH')!;
    expect(patch.body).toEqual({ overrideReason: 'New lab reason' });
    expect(server.data.targets.find((t) => t.id === target.id)!.overrideReason).toBe('New lab reason');
  });

  it('targets: test polling backs off, keeps the request id, and Check result asks again', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let pending = true;
      let pollCount = 0;
      let srv: MockServer;
      const { server } = await renderApp({ hash: '#/admin/targets' });
      srv = server;
      // Keep the result pending until the test says otherwise.
      const base = globalThis.fetch;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (/\/test\/req-0001$/.test(url)) pollCount++;
        if (pending && /\/test\/req-/.test(url)) return new Response(JSON.stringify({ requestId: url.split('/').pop(), status: 'pending', samples: [] }), { status: 200 });
        return base(input, init);
      }) as typeof fetch;
      const target = srv.data.targets.find((t) => t.state === 'active')!;
      await screen.findByRole('table', { name: 'Targets' });
      window.location.hash = hashOf(`/admin/targets/${encodeURIComponent(target.id)}`);
      fireEvent.click(await screen.findByRole('button', { name: 'Run test' }));
      await screen.findByText('Request req-0001');
      // Ten minutes of polling: intervals grow to 30 s, so far fewer than the 48 s / 800 ms
      // fixed polling would have made, and the panel pauses instead of giving up.
      const polls = () => pollCount;
      await vi.advanceTimersByTimeAsync(11 * 60_000);
      await screen.findByText(/No result yet/);
      // Paused: no more automatic polls.
      const paused = polls();
      expect(paused).toBeGreaterThan(5);
      expect(paused).toBeLessThan(30);
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(polls()).toBe(paused);
      // The request id is kept and Check result asks again.
      expect(screen.getByText('Request req-0001')).toBeTruthy();
      pending = false;
      fireEvent.click(screen.getByRole('button', { name: 'Check result' }));
      // The mock answers pending once more, then finished; polling resumes from the fast end.
      await vi.advanceTimersByTimeAsync(5_000);
      const results = await screen.findByRole('table', { name: 'Test results' });
      expect(within(results).getAllByText(/reached/).length).toBeGreaterThan(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('list filters are sent to the server as query parameters', async () => {
    const { server } = await renderApp({ hash: '#/admin/targets' });
    const table = await screen.findByRole('table', { name: 'Targets' });
    const before = within(table).getAllByRole('row').length;
    pick(screen.getByLabelText('State'), 'learning');
    await waitFor(() => expect(server.requests.some((r) => r.path === '/api/admin/targets' && r.query.state === 'learning')).toBe(true));
    await waitFor(() => expect(within(screen.getByRole('table', { name: 'Targets' })).getAllByRole('row').length).toBeLessThan(before));
    const host = server.data.targets.find((t) => t.state === 'learning')!.host;
    type(screen.getByLabelText('Hostname or IP'), host);
    fireEvent.submit(screen.getByRole('search', { name: 'Filter Targets' }));
    await waitFor(() => expect(server.requests.some((r) => r.query.host === host && r.query.state === 'learning')).toBe(true));
    type(screen.getByLabelText('Hostname or IP'), 'no-such-host');
    fireEvent.submit(screen.getByRole('search', { name: 'Filter Targets' }));
    await screen.findByText('No targets match these filters');
  });

  it('list: a failed Load more shows an error with Retry', async () => {
    const fail = { on: true };
    let srv: MockServer | undefined;
    const { server } = await renderApp({
      hash: '#/mesh',
      mutate: setting('api.max_page_size', 1),
      overrides: { 'GET /api/admin/targets': flaky(() => srv!, /cursor=/, fail) },
    });
    srv = server;
    window.location.hash = '#/admin/targets';
    await screen.findByRole('table', { name: 'Targets' });
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toMatch(/More rows could not be loaded/);
    fail.on = false;
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(within(screen.getByRole('table', { name: 'Targets' })).getAllByRole('row')).toHaveLength(1 + 2));
    expect(server.data.targets).toHaveLength(2);
  });

  it('audit log reads past pages the action filter emptied, and never shows "no match" beside more', async () => {
    const { server } = await renderApp({ hash: '#/admin/audit-log', mutate: setting('api.max_page_size', 2) });
    // 2 * MAX_EMPTY_PAGES + 3 updates push the seed import entry past the first load's bound.
    for (let i = 0; i < 2 * MAX_EMPTY_PAGES + 3; i++) await server.handle({ method: 'PATCH', url: `/api/admin/targets/${encodeURIComponent(server.data.targets[0]!.id)}`, body: { label: `l${i}` } });
    await screen.findByRole('table', { name: /Audit entries/ });
    pick(screen.getByLabelText('Action'), 'import');
    fireEvent.submit(screen.getByRole('search', { name: 'Filter the audit log' }));
    await screen.findByText('No matching entries yet');
    expect(screen.queryByText('No audit entries match')).toBeNull();
    const reads = server.requests.filter((r) => r.path === '/api/admin/audit-log' && r.query.action === 'import').length;
    expect(reads).toBe(MAX_EMPTY_PAGES);
    fireEvent.click(screen.getByRole('button', { name: 'Search older entries' }));
    const table = await screen.findByRole('table', { name: /Audit entries/ });
    expect(within(table).getAllByRole('row')).toHaveLength(2);
    expect(within(table).getByText('import')).toBeTruthy();
    expect(screen.queryByText('No audit entries match')).toBeNull();
  });

  it('audit log: a failed Load older entries shows an error with Retry', async () => {
    const fail = { on: true };
    let srv: MockServer | undefined;
    const { server } = await renderApp({
      hash: '#/admin/audit-log',
      mutate: setting('api.max_page_size', 2),
      overrides: { 'GET /api/admin/audit-log': flaky(() => srv!, /cursor=/, fail) },
    });
    srv = server;
    for (let i = 0; i < 3; i++) await server.handle({ method: 'PATCH', url: `/api/admin/targets/${encodeURIComponent(server.data.targets[0]!.id)}`, body: { label: `l${i}` } });
    window.location.hash = '#/admin/audit-log?x=1';
    await waitFor(() => expect(within(screen.getByRole('table', { name: /Audit entries/ })).getAllByRole('row')).toHaveLength(3));
    fireEvent.click(screen.getByRole('button', { name: 'Load older entries' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toMatch(/Older entries could not be loaded/);
    fail.on = false;
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(within(screen.getByRole('table', { name: /Audit entries/ })).getAllByRole('row')).toHaveLength(5));
  });
});
