import { SettingsSchema, api, isSettingKey, type Json, type ResourceRow, type Setting } from '@routemon/contracts';
import { z } from 'zod';
import { ADMIN_EMAILS_KEY, PUBLIC_READ_KEY } from './access';
import { HttpError, describeIssues, readJsonBody, unprocessable } from './http';
import { rowSchemaFor, storageError, writeAudit, type HookContext, type ResourceRegistry } from './resources';

/**
 * Settings, audit log and config export/import routes.
 *
 * Settings keys are validated against the contract settings schema. Two access keys that are
 * not in the contract yet are accepted with their own schemas (see contract requests).
 */

const EXTENSION_SETTINGS: Record<string, z.ZodType> = {
  [ADMIN_EMAILS_KEY]: z.array(z.email()),
  [PUBLIC_READ_KEY]: z.boolean(),
};

export function settingValue(key: string, value: unknown): Json {
  const schema = isSettingKey(key) ? SettingsSchema.shape[key] : EXTENSION_SETTINGS[key];
  if (!schema) throw unprocessable(`key: unknown setting ${key}`);
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw unprocessable(`value: ${describeIssues(parsed.error.issues)}`);
  return parsed.data as Json;
}

export async function putSetting(key: string, request: Request, h: HookContext): Promise<Setting> {
  const body = api.SettingPutRequest.safeParse(await readJsonBody(request));
  if (!body.success) throw unprocessable(describeIssues(body.error.issues));
  const value = settingValue(key, body.data.value);
  const before = await h.ctx.repos.settings.get(key);
  const after = await h.ctx.repos.settings.set(key, value, h.identity.user, h.now);
  await writeAudit(h, 'settings', 'settings', key, before?.value ?? null, after.value);
  return after;
}

/* ---------- export / import ---------- */

/**
 * Most rows one import may write. Each row costs up to three queries (read, write, re-read) and
 * Workers Paid allows 1,000 per invocation. Contract request: a batched import in ResourceStore.
 */
export const IMPORT_MAX_ROWS = 250;

export async function exportConfig(registry: ResourceRegistry, h: HookContext): Promise<api.ConfigDocument> {
  const resources: Record<string, ResourceRow[]> = {};
  for (const r of registry.all()) resources[r.definition.name] = await h.ctx.repos.resources.exportAll(r.definition);
  return { version: 1, exportedAt: h.now, resources, settings: await h.ctx.repos.settings.getAll() };
}

/**
 * Validates the whole document first, then upserts rows by primary key and settings by key,
 * keeping the document's values (timestamps and authors included) so an export imported into an
 * empty database reproduces the same rows. Rows not in the document are left alone.
 */
export async function importConfig(registry: ResourceRegistry, request: Request, h: HookContext): Promise<api.ImportResponse> {
  const parsed = api.ConfigDocument.safeParse(await readJsonBody(request));
  if (!parsed.success) throw unprocessable(describeIssues(parsed.error.issues));
  const doc = parsed.data;

  const plan: { name: string; rows: ResourceRow[] }[] = [];
  let total = 0;
  for (const [name, rows] of Object.entries(doc.resources)) {
    if (!registry.has(name)) throw unprocessable(`resources.${name}: no such resource`);
    const def = registry.get(name).definition;
    const schema = rowSchemaFor(def);
    const ok: ResourceRow[] = [];
    const seen = new Set<string>();
    rows.forEach((row, i) => {
      const r = schema.safeParse(row);
      if (!r.success) throw unprocessable(`resources.${name}[${i}]: ${describeIssues(r.error.issues)}`);
      const id = String(r.data[def.primaryKey]);
      if (seen.has(id)) throw unprocessable(`resources.${name}[${i}]: duplicate ${def.primaryKey} ${id}`);
      seen.add(id);
      ok.push(r.data);
    });
    plan.push({ name, rows: ok });
    total += ok.length;
  }
  const settings = doc.settings.map((s, i) => {
    try {
      return { ...s, value: settingValue(s.key, s.value) };
    } catch (e) {
      throw unprocessable(`settings[${i}]: ${e instanceof Error ? e.message : String(e)}`);
    }
  });
  if (total > IMPORT_MAX_ROWS) throw unprocessable(`resources: ${total} rows exceed the import limit of ${IMPORT_MAX_ROWS}`);

  const imported: Record<string, number> = {};
  for (const { name, rows } of plan) {
    const def = registry.get(name).definition;
    const asClient = { ...def, idStrategy: 'client' as const };
    for (const row of rows) {
      const id = String(row[def.primaryKey]);
      try {
        if (await h.ctx.repos.resources.get(def, id)) await h.ctx.repos.resources.update(def, id, row);
        else await h.ctx.repos.resources.create(asClient, row);
      } catch (e) {
        try {
          storageError(e);
        } catch (mapped) {
          if (mapped instanceof HttpError) throw new HttpError(mapped.status, mapped.code, `resources.${name} ${id}: ${mapped.message}`);
          throw mapped;
        }
      }
    }
    imported[name] = rows.length;
  }
  for (const s of settings) await h.ctx.repos.settings.set(s.key, s.value, s.updatedBy, s.updatedAt);

  const result = { imported, settings: settings.length };
  await writeAudit(h, 'import', 'config', null, { exportedAt: doc.exportedAt }, result);
  return result;
}
