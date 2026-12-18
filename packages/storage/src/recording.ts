import type { SqlDatabase, SqlResult, SqlStatement } from '@routemon/contracts';

/**
 * A database that records write statements instead of executing them. Used to turn the seed
 * loader's repository calls into a SQL file for `wrangler d1 execute --file`.
 * Reads return nothing, so only write-only flows (the fill-mode seed) are meaningful.
 */
export interface RecordingDatabase extends SqlDatabase {
  readonly statements: { sql: string; params: unknown[] }[];
}

class RecordingStatement implements SqlStatement {
  constructor(
    private readonly log: { sql: string; params: unknown[] }[],
    readonly sql: string,
    readonly params: unknown[] = [],
  ) {}
  bind(...values: unknown[]): SqlStatement {
    return new RecordingStatement(this.log, this.sql, values);
  }
  async first<T>(): Promise<T | null> {
    return null;
  }
  async all<T>(): Promise<SqlResult<T>> {
    return { results: [], meta: {} };
  }
  async run<T>(): Promise<SqlResult<T>> {
    this.log.push({ sql: this.sql, params: this.params });
    return { results: [], meta: { changes: 1, last_row_id: this.log.length } };
  }
}

export function createRecordingDb(): RecordingDatabase {
  const statements: { sql: string; params: unknown[] }[] = [];
  return {
    statements,
    prepare: (q) => new RecordingStatement(statements, q),
    async batch<T>(stmts: SqlStatement[]) {
      const out: SqlResult<T>[] = [];
      for (const s of stmts) out.push(await s.run<T>());
      return out;
    },
  };
}

function literal(v: unknown): string {
  if (v === null) return 'NULL';
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new Error('non-finite number');
    return String(v);
  }
  if (typeof v === 'boolean') return v ? '1' : '0';
  if (typeof v === 'string') return `'${v.replace(/'/g, "''")}'`;
  throw new Error(`cannot render ${typeof v} as SQL literal`);
}

/** Renders recorded statements as SQL text with literals substituted for placeholders. */
export function renderSql(statements: { sql: string; params: unknown[] }[]): string {
  return statements
    .map(({ sql, params }) => {
      let i = 0;
      const text = sql.replace(/\?/g, () => {
        if (i >= params.length) throw new Error('too few parameters');
        return literal(params[i++]);
      });
      if (i !== params.length) throw new Error('too many parameters');
      return text.replace(/\s+/g, ' ').trim() + ';';
    })
    .join('\n') + '\n';
}
