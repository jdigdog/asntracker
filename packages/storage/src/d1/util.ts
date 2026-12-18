import { DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE, type Page, type PageRequest } from '@routemon/contracts';

export type Row = Record<string, unknown>;

export const toJson = (v: unknown): string => JSON.stringify(v);

export function fromJson<T>(v: unknown): T {
  if (typeof v !== 'string') throw new Error(`expected JSON text, got ${typeof v}`);
  return JSON.parse(v) as T;
}

export const fromJsonNullable = <T>(v: unknown): T | null => (v === null || v === undefined ? null : fromJson<T>(v));

export const toBool = (v: unknown): boolean => v === 1 || v === true;
export const toBoolNullable = (v: unknown): boolean | null => (v === null || v === undefined ? null : toBool(v));
export const bit = (v: boolean): number => (v ? 1 : 0);
export const bitNullable = (v: boolean | null): number | null => (v === null ? null : bit(v));

export const str = (v: unknown): string => String(v);
export const strNullable = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
export const num = (v: unknown): number => Number(v);
export const numNullable = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

export function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_PAGE_SIZE;
  return Math.max(1, Math.min(MAX_PAGE_SIZE, Math.floor(limit)));
}

/** Keyset cursor: the sort key and id of the last row returned. */
export interface CursorKey {
  k: string | number;
  id: string | number;
}

export function encodeCursor(key: CursorKey): string {
  return btoa(JSON.stringify(key)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function decodeCursor(cursor: string | undefined): CursorKey | null {
  if (!cursor) return null;
  try {
    const b64 = cursor.replace(/-/g, '+').replace(/_/g, '/');
    const parsed = JSON.parse(atob(b64)) as CursorKey;
    if ((typeof parsed.k === 'string' || typeof parsed.k === 'number') && (typeof parsed.id === 'string' || typeof parsed.id === 'number')) {
      return parsed;
    }
  } catch {
    /* fall through */
  }
  throw new Error('invalid cursor');
}

/**
 * Builds a keyset page. Rows must have been fetched with LIMIT limit + 1 in the cursor order.
 */
export function toPage<T>(rows: T[], limit: number, keyOf: (item: T) => CursorKey): Page<T> {
  const items = rows.slice(0, limit);
  const last = items[items.length - 1];
  return { items, nextCursor: rows.length > limit && last !== undefined ? encodeCursor(keyOf(last)) : null };
}

/** WHERE fragment for keyset pagination over (sortColumn, idColumn). */
export function keysetClause(
  page: PageRequest | undefined,
  sortColumn: string,
  idColumn: string,
  direction: 'asc' | 'desc',
): { sql: string; params: unknown[] } {
  const c = decodeCursor(page?.cursor);
  if (!c) return { sql: '', params: [] };
  const op = direction === 'asc' ? '>' : '<';
  return { sql: `(${sortColumn} ${op} ? OR (${sortColumn} = ? AND ${idColumn} ${op} ?))`, params: [c.k, c.k, c.id] };
}

/** Joins non-empty WHERE fragments. */
export function where(parts: { sql: string; params: unknown[] }[]): { sql: string; params: unknown[] } {
  const used = parts.filter((p) => p.sql !== '');
  return {
    sql: used.length ? 'WHERE ' + used.map((p) => p.sql).join(' AND ') : '',
    params: used.flatMap((p) => p.params),
  };
}

export const cond = (sql: string, ...params: unknown[]) => ({ sql, params });

/** Placeholder list for IN clauses: (?, ?, ?). */
export const placeholders = (n: number) => '(' + Array.from({ length: n }, () => '?').join(', ') + ')';

/** D1 limits bound parameters per statement; chunk IN lists to stay well under it. */
export const IN_CHUNK = 90;
export function chunks<T>(items: T[], size = IN_CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}
