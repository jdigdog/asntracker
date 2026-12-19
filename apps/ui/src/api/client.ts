import type { Json } from '@routemon/contracts';
import { OPERATIONS, type OperationId, type Operations } from './generated';

/** Error from an API call: HTTP status plus the contract error code and message. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

/** True when T names at least one key (Record<string, never> means no parameters). */
type HasKeys<T> = string extends keyof T ? false : keyof T extends never ? false : true;

export type CallArgs<K extends OperationId> = (HasKeys<Operations[K]['pathParams']> extends true
  ? { path: Operations[K]['pathParams'] }
  : { path?: undefined }) & {
  query?: Partial<Operations[K]['query']>;
  body?: Operations[K]['body'];
  signal?: AbortSignal | undefined;
};

type QueryValue = string | number | boolean | null | undefined;

export function buildUrl(template: string, path: Record<string, string | number> | undefined, query: Record<string, QueryValue> | undefined): string {
  const filled = template.replace(/\{(\w+)\}/g, (_, name: string) => {
    const v = path?.[name];
    if (v === undefined) throw new Error(`missing path parameter ${name}`);
    return encodeURIComponent(String(v));
  });
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
  const s = qs.toString();
  return s ? `${filled}?${s}` : filled;
}

async function send(method: string, url: string, body: unknown, signal: AbortSignal | undefined): Promise<unknown> {
  const init: RequestInit = { method: method.toUpperCase(), credentials: 'same-origin', headers: { accept: 'application/json' } };
  if (signal) init.signal = signal;
  if (body !== undefined) {
    init.body = JSON.stringify(body);
    init.headers = { accept: 'application/json', 'content-type': 'application/json' };
  }
  let res: Response;
  try {
    res = await fetch(url, init);
  } catch (e) {
    if ((e as Error).name === 'AbortError') throw e;
    throw new ApiError(0, 'network', 'The API could not be reached.');
  }
  const text = await res.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }
  if (!res.ok) {
    const err = (parsed as { error?: { code?: string; message?: string } } | null)?.error;
    throw new ApiError(res.status, err?.code ?? 'http_error', err?.message ?? `HTTP ${res.status}`);
  }
  return parsed;
}

/** Typed call to an operation in the contracts route table. */
export function call<K extends OperationId>(op: K, args: CallArgs<K> = {} as CallArgs<K>): Promise<Operations[K]['response']> {
  const spec = OPERATIONS[op];
  const url = buildUrl(spec.path, args.path as Record<string, string | number> | undefined, args.query as Record<string, QueryValue> | undefined);
  return send(spec.method, url, args.body, args.signal) as Promise<Operations[K]['response']>;
}

/*
 * Generic admin resource calls. The route table lists the generic list route
 * (GET /api/admin/{resource}) and the full set for targets; the routes below follow the same
 * shape for any resource registered in /api/admin/_modules (see the contract request in the
 * UI pull request).
 */
export type Row = Record<string, Json>;

const resourcePath = (resource: string, id?: string, ...rest: string[]) =>
  ['/api/admin', resource, ...(id === undefined ? [] : [id]), ...rest].map((s, i) => (i === 0 ? s : encodeURIComponent(s))).join('/');

export const adminResource = {
  /**
   * One page of rows. `filters` maps filterable field names to values, sent as query parameters
   * (exact match; the real listRows ignores names that are not filterable fields).
   */
  list: (resource: string, query: { cursor?: string; limit?: number; filters?: Record<string, string> } = {}, signal?: AbortSignal) => {
    const { filters, ...paging } = query;
    return send('get', buildUrl(OPERATIONS.listResource.path, { resource }, { ...filters, ...paging }), undefined, signal) as Promise<{ items: Row[]; nextCursor: string | null }>;
  },
  get: (resource: string, id: string, signal?: AbortSignal) => send('get', resourcePath(resource, id), undefined, signal) as Promise<Row>,
  create: (resource: string, body: Record<string, unknown>) => send('post', resourcePath(resource), body, undefined) as Promise<Row>,
  update: (resource: string, id: string, body: Record<string, unknown>) => send('patch', resourcePath(resource, id), body, undefined) as Promise<Row>,
  remove: (resource: string, id: string) => send('delete', resourcePath(resource, id), undefined, undefined) as Promise<{ outcome: string }>,
  action: (resource: string, id: string, action: string) => send('post', resourcePath(resource, id, action), undefined, undefined),
  actionResult: (resource: string, id: string, action: string, subId: string, signal?: AbortSignal) =>
    send('get', resourcePath(resource, id, action, subId), undefined, signal),
};
