import {
  ResourceDefinition as ResourceDefinitionSchema,
  type FieldSchema,
  type Json,
  type Page,
  type PageRequest,
  type ResourceDefinition,
  type ResourceRow,
  type ResourceStore,
  type SqlDatabase,
} from '@routemon/contracts';
import { type Row, clampLimit, cond, keysetClause, toPage, where } from './util';

const IDENT = /^[a-z][a-z0-9_]*$/;

interface Resolved {
  def: ResourceDefinition;
  byName: Map<string, FieldSchema>;
  pkColumn: string;
  sortColumn: string;
}

/** Validates the definition (identifiers included) before any SQL is built from it. */
function resolve(def: ResourceDefinition): Resolved {
  const d = ResourceDefinitionSchema.parse(def);
  const byName = new Map(d.fields.map((f) => [f.name, f]));
  const pkColumn = byName.get(d.primaryKey)?.column ?? d.primaryKey;
  const sortColumn = byName.get(d.sort.field)?.column ?? pkColumn;
  for (const c of [pkColumn, sortColumn]) if (!IDENT.test(c)) throw new Error(`invalid column ${c}`);
  return { def: d, byName, pkColumn, sortColumn };
}

function toDb(f: FieldSchema | undefined, v: Json): unknown {
  if (v === null) return null;
  if (f?.type === 'boolean') return v ? 1 : 0;
  if (f?.type === 'json') return JSON.stringify(v);
  return v;
}

function fromDb(f: FieldSchema, v: unknown): Json {
  if (v === null || v === undefined) return null;
  if (f.type === 'boolean') return v === 1 || v === true;
  if (f.type === 'json') return JSON.parse(String(v)) as Json;
  if (f.type === 'integer' || f.type === 'number') return Number(v);
  return v as Json;
}

function rowOut(r: Resolved, row: Row): ResourceRow {
  const out: ResourceRow = {};
  if (!r.byName.has(r.def.primaryKey)) out[r.def.primaryKey] = row[r.pkColumn] as Json;
  for (const f of r.def.fields) out[f.name] = fromDb(f, row[f.column]);
  return out;
}

function writable(r: Resolved, input: ResourceRow): [string, unknown][] {
  const cols: [string, unknown][] = [];
  for (const [name, value] of Object.entries(input)) {
    if (name === r.def.primaryKey) continue;
    const f = r.byName.get(name);
    if (!f) throw new Error(`unknown field ${name} for resource ${r.def.name}`);
    cols.push([f.column, toDb(f, value)]);
  }
  return cols;
}

export class D1ResourceStore implements ResourceStore {
  constructor(
    private readonly db: SqlDatabase,
    private readonly newId: () => string,
  ) {}

  async list(def: ResourceDefinition, filter: Record<string, Json>, page?: PageRequest): Promise<Page<ResourceRow>> {
    const r = resolve(def);
    const limit = clampLimit(page?.limit);
    const parts = Object.entries(filter).map(([name, value]) => {
      const f = r.byName.get(name);
      if (!f || !f.filterable) throw new Error(`field ${name} is not filterable on ${r.def.name}`);
      return value === null ? cond(`${f.column} IS NULL`) : cond(`${f.column} = ?`, toDb(f, value));
    });
    const dir = r.def.sort.direction;
    const w = where([...parts, keysetClause(page, r.sortColumn, r.pkColumn, dir)]);
    const order = dir === 'asc' ? 'ASC' : 'DESC';
    const { results } = await this.db
      .prepare(`SELECT * FROM ${r.def.table} ${w.sql} ORDER BY ${r.sortColumn} ${order}, ${r.pkColumn} ${order} LIMIT ?`)
      .bind(...w.params, limit + 1)
      .all<Row>();
    const p = toPage(results, limit, (row) => ({ k: row[r.sortColumn] as string | number, id: row[r.pkColumn] as string | number }));
    return { items: p.items.map((row) => rowOut(r, row)), nextCursor: p.nextCursor };
  }

  async get(def: ResourceDefinition, id: string) {
    const r = resolve(def);
    const row = await this.db.prepare(`SELECT * FROM ${r.def.table} WHERE ${r.pkColumn} = ?`).bind(id).first<Row>();
    return row ? rowOut(r, row) : null;
  }

  async create(def: ResourceDefinition, input: ResourceRow) {
    const r = resolve(def);
    const supplied = input[r.def.primaryKey];
    const id = r.def.idStrategy === 'uuid' ? this.newId() : supplied;
    if (typeof id !== 'string' || id === '') throw new Error(`resource ${r.def.name} needs a ${r.def.primaryKey}`);
    const cols = writable(r, input);
    const names = [r.pkColumn, ...cols.map(([c]) => c)];
    await this.db
      .prepare(`INSERT INTO ${r.def.table} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`)
      .bind(id, ...cols.map(([, v]) => v))
      .run();
    const created = await this.get(def, id);
    if (!created) throw new Error('create failed');
    return created;
  }

  async update(def: ResourceDefinition, id: string, patch: ResourceRow) {
    const r = resolve(def);
    const cols = writable(r, patch);
    if (cols.length > 0) {
      await this.db
        .prepare(`UPDATE ${r.def.table} SET ${cols.map(([c]) => `${c} = ?`).join(', ')} WHERE ${r.pkColumn} = ?`)
        .bind(...cols.map(([, v]) => v), id)
        .run();
    }
    return this.get(def, id);
  }

  async remove(def: ResourceDefinition, id: string, _at: string): Promise<'deleted' | 'retired' | 'not_found'> {
    const r = resolve(def);
    const policy = r.def.deletePolicy;
    if (policy.kind === 'never') throw new Error(`resource ${r.def.name} cannot be deleted`);
    if (!(await this.get(def, id))) return 'not_found';
    if (policy.kind === 'retire-if-referenced') {
      for (const ref of policy.referencedBy) {
        const hit = await this.db.prepare(`SELECT 1 AS x FROM ${ref.table} WHERE ${ref.column} = ? LIMIT 1`).bind(id).first<Row>();
        if (hit) {
          const stateCol = r.byName.get(policy.stateField)?.column;
          if (!stateCol) throw new Error(`state field ${policy.stateField} not defined on ${r.def.name}`);
          await this.db.prepare(`UPDATE ${r.def.table} SET ${stateCol} = ? WHERE ${r.pkColumn} = ?`).bind(policy.retiredValue, id).run();
          return 'retired';
        }
      }
    }
    await this.db.prepare(`DELETE FROM ${r.def.table} WHERE ${r.pkColumn} = ?`).bind(id).run();
    return 'deleted';
  }

  async exportAll(def: ResourceDefinition) {
    const r = resolve(def);
    const { results } = await this.db
      .prepare(`SELECT * FROM ${r.def.table} ORDER BY ${r.pkColumn} LIMIT ?`)
      .bind(r.def.exportLimit)
      .all<Row>();
    return results.map((row) => rowOut(r, row));
  }
}
