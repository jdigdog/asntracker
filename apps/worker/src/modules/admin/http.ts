import {
  SettingsSchema,
  isSettingKey,
  type Json,
  type ModuleContext,
  type RouteSpec,
  type SettingKey,
  type Settings,
  type api,
} from '@routemon/contracts';

/**
 * Shared HTTP plumbing for the api and admin modules: responses, errors, route matching against
 * the contract route table, parameter validation and a per-request settings snapshot.
 *
 * The api and admin modules each keep an identical copy of this file (modules may not import
 * each other); a test fails when the copies drift. Contract request: hoist it into contracts.
 */

export type ErrorCode = (typeof api.ERROR_CODES)[number];

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

export const badRequest = (message: string) => new HttpError(400, 'bad_request', message);
export const notFound = (message = 'not found') => new HttpError(404, 'not_found', message);
export const unprocessable = (message: string) => new HttpError(422, 'validation_failed', message);
export const conflict = (message: string) => new HttpError(409, 'conflict', message);

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };

export function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

export function errorJson(e: HttpError): Response {
  return json(e.status, { error: { code: e.code, message: e.message } });
}

/** Converts a thrown value into a response; unexpected errors become a logged 500. */
export function toErrorResponse(e: unknown, ctx: ModuleContext, module: string): Response {
  if (e instanceof HttpError) return errorJson(e);
  ctx.log.error('request failed', { module, error: String(e) });
  return errorJson(new HttpError(500, 'internal', 'internal error'));
}

/* ---------- routing ---------- */

export interface RoutePattern {
  method: string;
  path: string;
  regex: RegExp;
  names: string[];
}

export function compilePath(method: string, path: string): RoutePattern {
  const names: string[] = [];
  const source = path
    .split('/')
    .map((seg) => {
      const m = /^\{(\w+)\}$/.exec(seg);
      if (!m) return seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      names.push(m[1]!);
      return '([^/]+)';
    })
    .join('/');
  return { method: method.toUpperCase(), path, regex: new RegExp(`^${source}/?$`), names };
}

/** Path parameters when the pattern matches, otherwise null. */
export function matchPath(p: RoutePattern, method: string, pathname: string): Record<string, string> | null {
  if (p.method !== method.toUpperCase()) return null;
  const m = p.regex.exec(pathname);
  if (!m) return null;
  const out: Record<string, string> = {};
  for (let i = 0; i < p.names.length; i++) {
    try {
      out[p.names[i]!] = decodeURIComponent(m[i + 1]!);
    } catch {
      // A malformed percent escape names no resource: no match, so the request ends as a 404.
      return null;
    }
  }
  return out;
}

/** True when some pattern matches the path with another method (for 405 answers). */
export function pathKnown(patterns: RoutePattern[], pathname: string): boolean {
  return patterns.some((p) => p.regex.test(pathname));
}

/**
 * Validates path and query parameters with the schemas in the route spec. Unknown query
 * parameters are ignored. Path parameters that fail validation answer 404; query parameters 400.
 */
export function parseParams(spec: RouteSpec, url: URL, path: Record<string, string>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const p of spec.params) {
    const raw = p.in === 'path' ? path[p.name] : (url.searchParams.get(p.name) ?? undefined);
    if (raw === undefined || raw === '') {
      if (p.required) throw badRequest(`missing ${p.in} parameter: ${p.name}`);
      continue;
    }
    const parsed = p.schema.safeParse(raw);
    if (!parsed.success) {
      if (p.in === 'path') throw notFound(`not found: ${p.name}`);
      throw badRequest(`invalid query parameter: ${p.name}`);
    }
    out[p.name] = parsed.data;
  }
  return out;
}

export async function readJsonBody(request: Request): Promise<unknown> {
  const text = await request.text();
  if (text.trim() === '') return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw badRequest('body is not valid JSON');
  }
}

/** One-line description of a zod error: "field: message; field: message". */
export function describeIssues(issues: readonly { path: readonly PropertyKey[]; message: string }[]): string {
  return issues
    .slice(0, 5)
    .map((i) => `${i.path.length ? i.path.map(String).join('.') : 'body'}: ${i.message}`)
    .join('; ');
}

/* ---------- time ranges ---------- */

const HOUR_MS = 3_600_000;

export interface Range {
  from: string;
  to: string;
}

/** Validates order and length of a range. maxHours comes from api.max_range_hours. */
export function checkRange(from: string, to: string, maxHours: number): Range {
  const f = Date.parse(from);
  const t = Date.parse(to);
  if (!(f <= t)) throw badRequest('from must not be after to');
  if ((t - f) / HOUR_MS > maxHours) throw new HttpError(400, 'range_too_large', `range exceeds ${maxHours} hours`);
  return { from: new Date(f).toISOString(), to: new Date(t).toISOString() };
}

/** Range for optional from/to filters on paginated lists (no length cap: pages bound the work). */
export function openRange(from: unknown, to: unknown, now: Date): Range | undefined {
  if (from === undefined && to === undefined) return undefined;
  const f = typeof from === 'string' ? new Date(Date.parse(from)).toISOString() : new Date(0).toISOString();
  const t = typeof to === 'string' ? new Date(Date.parse(to)).toISOString() : now.toISOString();
  if (f > t) throw badRequest('from must not be after to');
  return { from: f, to: t };
}

/* ---------- settings snapshot ---------- */

/** All settings rows, read once per request (one query) and validated per key on use. */
export interface RequestSettings {
  get<K extends SettingKey>(key: K): Settings[K];
  /** A raw value, for keys not yet in the contract settings schema. */
  raw(key: string): Json | undefined;
}

export async function loadSettings(ctx: ModuleContext): Promise<RequestSettings> {
  const rows = await ctx.repos.settings.getAll();
  const values = new Map<string, Json>(rows.map((r) => [r.key, r.value]));
  return {
    get<K extends SettingKey>(key: K): Settings[K] {
      const parsed = isSettingKey(key) ? SettingsSchema.shape[key].safeParse(values.get(key)) : null;
      if (!parsed?.success) throw new HttpError(500, 'internal', `setting ${key} is missing or invalid`);
      return parsed.data as Settings[K];
    },
    raw: (key) => values.get(key),
  };
}

/** Page size from the limit parameter, capped by api.max_page_size. */
export function pageLimit(limit: unknown, settings: RequestSettings): number {
  const cap = settings.get('api.max_page_size');
  return typeof limit === 'number' ? Math.min(limit, cap) : cap;
}

/** Storage throws on a malformed cursor; answer 400 instead of 500. */
export async function withCursor<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (e) {
    if (e instanceof Error && /invalid cursor/.test(e.message)) throw badRequest('invalid query parameter: cursor');
    throw e;
  }
}
