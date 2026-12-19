import { render, screen, waitFor } from '@testing-library/preact';
import type { Json, ResourceDefinition } from '@routemon/contracts';
import { expect, inject } from 'vitest';
import { buildMockData, type BuildOptions, type MockData } from '../mock/dataset';
import { mockFetch } from '../mock/fetch';
import { createMockServer, type MockServer, type MockServerOptions } from '../mock/server';
import { App } from '../src/app/App';

export interface RenderOptions extends MockServerOptions, BuildOptions {
  hash?: string;
  /** Edit the data before the server starts. */
  mutate?: (data: MockData) => void;
  /** Replace responses: key is "METHOD /api/path" (no query). */
  overrides?: Record<string, (url: string) => { status: number; body: unknown } | Promise<{ status: number; body: unknown }>>;
}

export function mockData(options: BuildOptions = {}) {
  return buildMockData(inject('scenarios'), options);
}

export function startServer(options: RenderOptions = {}): MockServer {
  const data = mockData(options);
  options.mutate?.(data);
  const server = createMockServer(data, options);
  const base = mockFetch(server);
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const key = `${(init?.method ?? 'GET').toUpperCase()} ${new URL(url, 'http://x').pathname}`;
    const o = options.overrides?.[key];
    if (o) {
      const r = await o(url);
      return new Response(JSON.stringify(r.body), { status: r.status, headers: { 'content-type': 'application/json' } });
    }
    return base(input, init);
  }) as typeof fetch;
  return server;
}

export async function renderApp(options: RenderOptions = {}) {
  const server = startServer(options);
  window.location.hash = options.hash ?? '#/mesh';
  const utils = render(<App />);
  await waitFor(() => expect(document.querySelector('.shell-header')).not.toBeNull(), { timeout: 5000 });
  return { server, ...utils };
}

export const hashOf = (path: string, query: Record<string, string> = {}) => {
  const qs = new URLSearchParams(query).toString();
  return `#${path}${qs ? `?${qs}` : ''}`;
};

export const extraModule = (): { definition: ResourceDefinition; rows: Record<string, Json>[] } => ({
  definition: {
    name: 'maintenance-notes',
    title: 'Maintenance notes',
    table: 'maintenance_notes',
    primaryKey: 'id',
    idStrategy: 'uuid',
    fields: [
      { name: 'id', column: 'id', type: 'string', label: 'Id', required: true, readOnly: true, listed: false, filterable: false },
      { name: 'title', column: 'title', type: 'string', label: 'Title', required: true, readOnly: false, listed: true, filterable: true },
      { name: 'regionId', column: 'region_id', type: 'reference', label: 'Region', required: false, readOnly: false, listed: true, filterable: true, references: 'regions' },
      { name: 'severity', column: 'severity', type: 'enum', label: 'Severity', required: true, readOnly: false, listed: true, filterable: true, options: ['low', 'high'], default: 'low' },
      { name: 'minutes', column: 'minutes', type: 'integer', label: 'Expected minutes', required: false, readOnly: false, listed: true, filterable: false },
      { name: 'active', column: 'active', type: 'boolean', label: 'Active', required: true, readOnly: false, listed: true, filterable: true, default: true },
      { name: 'body', column: 'body', type: 'text', label: 'Body', required: false, readOnly: false, listed: false, filterable: false, help: 'Shown to operators.' },
    ],
    deletePolicy: { kind: 'delete' },
    sort: { field: 'title', direction: 'asc' },
    exportLimit: 1000,
    actions: [],
  },
  rows: [{ id: 'maintenance-notes-1', title: 'Upstream maintenance', regionId: null, severity: 'low', minutes: 30, active: true, body: null }],
});

export { screen, waitFor };
