import {
  IsoTimestamp,
  Json,
  ResourceDefinition as ResourceDefinitionSchema,
  type AuditAction,
  type FieldSchema,
  type ModuleContext,
  type ResourceDefinition,
  type ResourceRow,
} from '@routemon/contracts';
import { z } from 'zod';
import type { Identity } from './access';
import { badRequest, conflict, describeIssues, notFound, readJsonBody, unprocessable, type RequestSettings } from './http';

/**
 * The generic admin layer. Given a resource definition (table, field schema, delete policy) and
 * optional hooks (validators, computed fields, actions), it serves list, get, create, update and
 * delete, and writes exactly one audit_log row with before and after values for every write.
 * A new admin module is a new AdminResource; no route code changes.
 */

export interface HookContext {
  ctx: ModuleContext;
  settings: RequestSettings;
  identity: Identity;
  /** Request time (UTC ISO). */
  now: string;
}

export interface Prepared {
  row: ResourceRow;
  /** Recorded as the audit row's reason (e.g. an override reason). */
  reason?: string | null;
}

export interface ActionOutcome {
  status: number;
  body: unknown;
  audit: { action: AuditAction; after: Json; reason?: string | null };
}

export interface ResourceAction {
  /** POST /api/admin/<resource>/<id>/<action>: a write; one audit row. */
  post?(row: ResourceRow, h: HookContext): Promise<ActionOutcome>;
  /** GET /api/admin/<resource>/<id>/<action>/<subId>: a read. */
  get?(row: ResourceRow, subId: string, h: HookContext): Promise<unknown>;
}

export interface AdminResource {
  definition: ResourceDefinition;
  /** Body schemas. Derived from the writable fields when omitted. */
  createSchema?: z.ZodType<Record<string, unknown>>;
  updateSchema?: z.ZodType<Record<string, unknown>>;
  /** Validate a parsed create body and fill computed fields. Throw HttpError(422) to refuse. */
  prepareCreate?(input: Record<string, unknown>, h: HookContext): Promise<Prepared>;
  /** Validate a parsed update body against the current row; return the patch to apply. */
  prepareUpdate?(input: Record<string, unknown>, before: ResourceRow, h: HookContext): Promise<Prepared>;
  afterUpdate?(before: ResourceRow, after: ResourceRow, h: HookContext): Promise<void>;
  /** Runs after a delete or retire; returns the row as it now stands (null when deleted). */
  afterRemove?(outcome: 'deleted' | 'retired', before: ResourceRow, h: HookContext): Promise<ResourceRow | null>;
  actions?: Record<string, ResourceAction>;
}

/** Path segments under /api/admin that are not resources. */
export const RESERVED_NAMES = ['_modules', 'audit-log', 'settings', 'config', 'report-drafts'];

export class ResourceRegistry {
  private readonly byName = new Map<string, AdminResource>();

  constructor(resources: AdminResource[]) {
    for (const r of resources) {
      const def = ResourceDefinitionSchema.parse(r.definition);
      if (RESERVED_NAMES.includes(def.name)) throw new Error(`resource name ${def.name} is reserved`);
      if (this.byName.has(def.name)) throw new Error(`resource ${def.name} registered twice`);
      if (def.actions.some((a) => !r.actions?.[a])) throw new Error(`resource ${def.name} lists an action it does not implement`);
      this.byName.set(def.name, r);
    }
  }

  get(name: string): AdminResource {
    const r = this.byName.get(name);
    if (!r) throw notFound('no such resource');
    return r;
  }

  has(name: string): boolean {
    return this.byName.has(name);
  }

  all(): AdminResource[] {
    return [...this.byName.values()];
  }
}

/* ---------- schemas derived from fields ---------- */

function valueSchema(f: FieldSchema): z.ZodType {
  switch (f.type) {
    case 'string':
    case 'text':
    case 'reference':
      return z.string();
    case 'integer':
      return z.number().int();
    case 'number':
      return z.number();
    case 'boolean':
      return z.boolean();
    case 'enum':
      return f.options && f.options.length > 0 ? z.enum(f.options as [string, ...string[]]) : z.string();
    case 'timestamp':
      return IsoTimestamp;
    case 'json':
      return Json;
  }
}

const fieldValue = (f: FieldSchema) => (f.required ? valueSchema(f) : valueSchema(f).nullable());

/** Create body: writable fields; required ones without a default must be present. */
export function createSchemaFor(def: ResourceDefinition): z.ZodType<Record<string, unknown>> {
  const shape: Record<string, z.ZodType> = {};
  if (def.idStrategy === 'client' && !def.fields.some((f) => f.name === def.primaryKey)) shape[def.primaryKey] = z.string().min(1);
  for (const f of def.fields) {
    if (f.readOnly) continue;
    shape[f.name] = f.required && f.default === undefined ? fieldValue(f) : fieldValue(f).optional();
  }
  return z.strictObject(shape) as z.ZodType<Record<string, unknown>>;
}

/** Update body: any subset of the writable fields. */
export function updateSchemaFor(def: ResourceDefinition): z.ZodType<Record<string, unknown>> {
  const shape: Record<string, z.ZodType> = {};
  for (const f of def.fields) if (!f.readOnly && f.name !== def.primaryKey) shape[f.name] = fieldValue(f).optional();
  return z.strictObject(shape) as z.ZodType<Record<string, unknown>>;
}

/** A full stored row, as exported: every field plus the primary key. */
export function rowSchemaFor(def: ResourceDefinition): z.ZodType<ResourceRow> {
  const shape: Record<string, z.ZodType> = { [def.primaryKey]: z.string().min(1) };
  for (const f of def.fields) shape[f.name] = f.name === def.primaryKey ? z.string().min(1) : fieldValue(f);
  return z.strictObject(shape) as unknown as z.ZodType<ResourceRow>;
}

function definedOnly(input: Record<string, unknown>): ResourceRow {
  const row: ResourceRow = {};
  for (const [k, v] of Object.entries(input)) if (v !== undefined) row[k] = v as Json;
  return row;
}

/** Fills defaults declared in the definition for fields the body left out. */
function withDefaults(def: ResourceDefinition, input: Record<string, unknown>): ResourceRow {
  const row = definedOnly(input);
  for (const f of def.fields) if (!f.readOnly && row[f.name] === undefined && f.default !== undefined) row[f.name] = f.default as Json;
  return row;
}

/* ---------- storage errors ---------- */

/** Maps constraint failures from the database to 409 and 422 answers. */
export function storageError(e: unknown): never {
  const msg = e instanceof Error ? e.message : String(e);
  if (/UNIQUE constraint failed|PRIMARY KEY/i.test(msg)) throw conflict('a row with the same identity already exists');
  if (/FOREIGN KEY constraint failed/i.test(msg)) throw unprocessable('a referenced row does not exist');
  if (/NOT NULL constraint failed|CHECK constraint failed/i.test(msg)) throw unprocessable('a value violates a table constraint');
  throw e;
}

async function stored<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (e) {
    return storageError(e);
  }
}

/* ---------- audit ---------- */

export async function writeAudit(
  h: HookContext,
  action: AuditAction,
  resource: string,
  resourceId: string | null,
  before: Json | null,
  after: Json | null,
  reason: string | null = null,
): Promise<void> {
  await h.ctx.repos.auditLog.append({ at: h.now, user: h.identity.user, role: h.identity.role, action, resource, resourceId, before, after, reason });
}

/* ---------- CRUD ---------- */

async function parseBody(request: Request, schema: z.ZodType<Record<string, unknown>>): Promise<Record<string, unknown>> {
  const parsed = schema.safeParse(await readJsonBody(request));
  if (!parsed.success) throw unprocessable(describeIssues(parsed.error.issues));
  return parsed.data;
}

function filterValue(f: FieldSchema, raw: string): Json {
  if (raw === 'null' && !f.required) return null;
  let v: unknown = raw;
  if (f.type === 'boolean') v = raw === 'true' ? true : raw === 'false' ? false : raw;
  else if (f.type === 'integer' || f.type === 'number') v = raw.trim() === '' ? raw : Number(raw);
  const parsed = valueSchema(f).safeParse(v);
  if (!parsed.success) throw badRequest(`invalid query parameter: ${f.name}`);
  return parsed.data as Json;
}

export async function listRows(res: AdminResource, url: URL, h: HookContext) {
  const def = res.definition;
  const filter: Record<string, Json> = {};
  for (const f of def.fields) {
    const raw = url.searchParams.get(f.name);
    if (raw !== null && f.filterable) filter[f.name] = filterValue(f, raw);
  }
  const limitRaw = url.searchParams.get('limit');
  let limit = h.settings.get('api.max_page_size');
  if (limitRaw !== null) {
    const n = Number(limitRaw);
    if (!Number.isInteger(n) || n < 1 || n > 500) throw badRequest('invalid query parameter: limit');
    limit = Math.min(limit, n);
  }
  const cursor = url.searchParams.get('cursor');
  try {
    return await h.ctx.repos.resources.list(def, filter, cursor ? { cursor, limit } : { limit });
  } catch (e) {
    if (e instanceof Error && /invalid cursor/.test(e.message)) throw badRequest('invalid query parameter: cursor');
    throw e;
  }
}

export async function getRow(res: AdminResource, id: string, h: HookContext): Promise<ResourceRow> {
  const row = await h.ctx.repos.resources.get(res.definition, id);
  if (!row) throw notFound(`no such ${res.definition.name} row`);
  return row;
}

export async function createRow(res: AdminResource, request: Request, h: HookContext): Promise<ResourceRow> {
  const def = res.definition;
  const input = await parseBody(request, res.createSchema ?? createSchemaFor(def));
  const prepared = res.prepareCreate ? await res.prepareCreate(input, h) : { row: withDefaults(def, input) };
  if (def.idStrategy === 'client') {
    const id = prepared.row[def.primaryKey];
    if (typeof id !== 'string' || id === '') throw unprocessable(`${def.primaryKey}: required`);
    if (await h.ctx.repos.resources.get(def, id)) throw conflict(`${def.name} ${id} already exists`);
  }
  const created = await stored(() => h.ctx.repos.resources.create(def, prepared.row));
  await writeAudit(h, 'create', def.name, String(created[def.primaryKey]), null, created, prepared.reason ?? null);
  return created;
}

export async function updateRow(res: AdminResource, id: string, request: Request, h: HookContext): Promise<ResourceRow> {
  const def = res.definition;
  const before = await getRow(res, id, h);
  const input = await parseBody(request, res.updateSchema ?? updateSchemaFor(def));
  const prepared = res.prepareUpdate ? await res.prepareUpdate(input, before, h) : { row: definedOnly(input) };
  const after = await stored(() => h.ctx.repos.resources.update(def, id, prepared.row));
  if (!after) throw notFound(`no such ${def.name} row`);
  if (res.afterUpdate) await res.afterUpdate(before, after, h);
  await writeAudit(h, 'update', def.name, id, before, after, prepared.reason ?? null);
  return after;
}

export async function removeRow(res: AdminResource, id: string, h: HookContext): Promise<{ outcome: 'deleted' | 'retired' }> {
  const def = res.definition;
  if (def.deletePolicy.kind === 'never') throw conflict(`${def.name} rows cannot be deleted`);
  const before = await getRow(res, id, h);
  const outcome = await stored(() => h.ctx.repos.resources.remove(def, id, h.now));
  if (outcome === 'not_found') throw notFound(`no such ${def.name} row`);
  const after = res.afterRemove ? await res.afterRemove(outcome, before, h) : outcome === 'retired' ? await h.ctx.repos.resources.get(def, id) : null;
  await writeAudit(h, outcome === 'retired' ? 'retire' : 'delete', def.name, id, before, after);
  return { outcome };
}

export async function postAction(res: AdminResource, id: string, name: string, h: HookContext): Promise<{ status: number; body: unknown }> {
  const action = res.actions?.[name]?.post;
  if (!action) throw notFound('no such action');
  const row = await getRow(res, id, h);
  const out = await action(row, h);
  await writeAudit(h, out.audit.action, res.definition.name, id, null, out.audit.after, out.audit.reason ?? null);
  return { status: out.status, body: out.body };
}

export async function getAction(res: AdminResource, id: string, name: string, subId: string, h: HookContext): Promise<unknown> {
  const action = res.actions?.[name]?.get;
  if (!action) throw notFound('no such action');
  return action(await getRow(res, id, h), subId, h);
}
