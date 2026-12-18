/**
 * Minimal subset of the D1 API that repository implementations use. The Workers D1 binding
 * satisfies it structurally, and so does the node:sqlite shim in contracts/testing.
 */
export interface SqlResultMeta {
  changes?: number;
  last_row_id?: number;
  [key: string]: unknown;
}

export interface SqlResult<T> {
  results: T[];
  meta: SqlResultMeta;
}

export interface SqlStatement {
  bind(...values: unknown[]): SqlStatement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<SqlResult<T>>;
  run<T = Record<string, unknown>>(): Promise<SqlResult<T>>;
}

export interface SqlDatabase {
  prepare(query: string): SqlStatement;
  /** Executes statements in one transaction. */
  batch<T = Record<string, unknown>>(statements: SqlStatement[]): Promise<SqlResult<T>[]>;
}
