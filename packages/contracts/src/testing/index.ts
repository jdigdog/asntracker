import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import type { SqlDatabase, SqlResult, SqlStatement } from '../interfaces/sql';
import type { MessageBus } from '../interfaces/message-bus';
import type { Clock, Logger, ModuleContext, Providers, RuntimeConfig } from '../interfaces/module';
import type { RawStore } from '../interfaces/raw-store';
import type { Repositories, SettingsReader } from '../repositories';
import type { QueueMessage } from '../messages';

/**
 * Test helpers. Import from '@routemon/contracts/testing' in tests only; never in Worker code
 * (it uses node:sqlite and node:fs).
 */

export const MIGRATIONS_DIR = fileURLToPath(new URL('../../migrations/', import.meta.url));

export function migrationFiles(): { name: string; sql: string }[] {
  return readdirSync(MIGRATIONS_DIR)
    .filter((f) => /^\d{4}_.+\.sql$/.test(f))
    .sort()
    .map((name) => ({ name, sql: readFileSync(MIGRATIONS_DIR + name, 'utf8') }));
}

function toSqlValue(v: unknown): null | number | bigint | string | Uint8Array {
  if (v === undefined) throw new TypeError('D1_TYPE_ERROR: undefined is not a supported bind value');
  if (v === null || typeof v === 'number' || typeof v === 'string' || typeof v === 'bigint') return v;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (v instanceof Uint8Array) return v;
  throw new TypeError(`D1_TYPE_ERROR: unsupported bind value of type ${typeof v}`);
}

class TestStatement implements SqlStatement {
  constructor(
    private readonly db: DatabaseSync,
    readonly sql: string,
    readonly params: (null | number | bigint | string | Uint8Array)[] = [],
  ) {}

  bind(...values: unknown[]): SqlStatement {
    return new TestStatement(this.db, this.sql, values.map(toSqlValue));
  }

  async first<T>(): Promise<T | null> {
    const row = this.db.prepare(this.sql).get(...this.params);
    return (row as T | undefined) ?? null;
  }

  async all<T>(): Promise<SqlResult<T>> {
    const rows = this.db.prepare(this.sql).all(...this.params) as T[];
    return { results: rows, meta: { changes: 0 } };
  }

  async run<T>(): Promise<SqlResult<T>> {
    return this.runSync<T>();
  }

  runSync<T>(): SqlResult<T> {
    const stmt = this.db.prepare(this.sql);
    if (/\breturning\b/i.test(this.sql)) {
      const rows = stmt.all(...this.params) as T[];
      return { results: rows, meta: { changes: rows.length } };
    }
    const info = stmt.run(...this.params);
    return { results: [], meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) } };
  }
}

export interface TestDatabase extends SqlDatabase {
  /** The underlying node:sqlite handle, for assertions. */
  readonly sqlite: DatabaseSync;
  exec(sql: string): void;
  close(): void;
}

/** In-memory SQLite database behaving like D1, with all migrations applied unless migrate is false. */
export function createTestDb(options: { migrate?: boolean } = {}): TestDatabase {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON;');
  const db: TestDatabase = {
    sqlite,
    prepare: (query: string) => new TestStatement(sqlite, query),
    async batch<T>(statements: SqlStatement[]): Promise<SqlResult<T>[]> {
      sqlite.exec('BEGIN');
      try {
        const out = statements.map((s) => (s as TestStatement).runSync<T>());
        sqlite.exec('COMMIT');
        return out;
      } catch (e) {
        sqlite.exec('ROLLBACK');
        throw e;
      }
    },
    exec: (sql: string) => sqlite.exec(sql),
    close: () => sqlite.close(),
  };
  if (options.migrate !== false) for (const m of migrationFiles()) sqlite.exec(m.sql);
  return db;
}

export class FakeBus implements MessageBus {
  readonly sent: QueueMessage[] = [];
  async send(message: QueueMessage): Promise<void> {
    this.sent.push(message);
  }
  async sendBatch(messages: QueueMessage[]): Promise<void> {
    this.sent.push(...messages);
  }
  ofType<T extends QueueMessage['type']>(type: T): Extract<QueueMessage, { type: T }>[] {
    return this.sent.filter((m): m is Extract<QueueMessage, { type: T }> => m.type === type);
  }
}

export class FakeRawStore implements RawStore {
  readonly objects = new Map<string, { body: string; metadata: Record<string, string> | undefined }>();
  async put(key: string, body: string, metadata?: Record<string, string>): Promise<void> {
    this.objects.set(key, { body, metadata });
  }
  async get(key: string): Promise<string | null> {
    return this.objects.get(key)?.body ?? null;
  }
}

/** A clock that returns a fixed instant and can be advanced. */
export function fixedClock(start: string | Date): Clock & { set(at: string | Date): void; advanceMinutes(n: number): void } {
  let t = new Date(start).getTime();
  return {
    now: () => new Date(t),
    set: (at) => {
      t = new Date(at).getTime();
    },
    advanceMinutes: (n) => {
      t += n * 60_000;
    },
  };
}

export interface CapturedLog {
  level: 'debug' | 'info' | 'warn' | 'error';
  message: string;
  fields: Record<string, unknown> | undefined;
}

export function captureLogger(): Logger & { entries: CapturedLog[] } {
  const entries: CapturedLog[] = [];
  const at = (level: CapturedLog['level']) => (message: string, fields?: Record<string, unknown>) => {
    entries.push({ level, message, fields });
  };
  return { entries, debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') };
}

export const NO_PROVIDERS: Providers = { probe: null, bgpPoll: null, bgpStream: null, narrator: null, origins: null, asnNames: null };

export const TEST_CONFIG: RuntimeConfig = { environment: 'test', accessTeamDomain: 'team.example.net', accessAud: 'test-aud' };

/**
 * Build a ModuleContext for tests. Pass repositories (e.g. createRepositories(createTestDb())
 * from @routemon/storage) and a settings reader; everything else defaults to fakes.
 */
export function createTestContext(
  parts: { repos: Repositories; settings: SettingsReader } & Partial<Omit<ModuleContext, 'repos' | 'settings'>>,
): ModuleContext & { bus: MessageBus; pending: Promise<unknown>[] } {
  const pending: Promise<unknown>[] = [];
  return {
    providers: NO_PROVIDERS,
    bus: new FakeBus(),
    raw: new FakeRawStore(),
    clock: fixedClock('2027-01-01T00:00:00Z'),
    log: captureLogger(),
    config: TEST_CONFIG,
    waitUntil: (p) => {
      pending.push(p);
    },
    ...parts,
    pending,
  };
}
