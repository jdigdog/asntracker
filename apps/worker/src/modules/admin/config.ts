import { SettingsSchema, api, isSettingKey, type Json, type ResourceRow, type Setting } from '@routemon/contracts';
import { z } from 'zod';
import { ADMIN_EMAILS_KEY, PUBLIC_READ_KEY } from './access';
import { DOH_URL_KEY } from './net';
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
  [DOH_URL_KEY]: z.url({ protocol: /^https$/ }),
};

/**
 * Refuses an admin list that would drop the caller's own address, so an admin cannot lock
 * themselves (and possibly everyone) out. The first admin is set outside the API, by writing
 * access.admin_emails directly into the settings table (wrangler d1 execute) or in the seed.
 */
function guardAdminEmails(key: string, value: Json, h: HookContext): void {
  if (key !== ADMIN_EMAILS_KEY) return;
  const list = Array.isArray(value) ? value.map((v) => String(v).toLowerCase()) : [];
  if (!list.includes(h.identity.user.toLowerCase())) {
    throw unprocessable(`value: ${ADMIN_EMAILS_KEY} must keep your own address (${h.identity.user}); ask another admin to remove it`);
  }
}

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
  guardAdminEmails(key, value, h);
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
 *
 * Import restores a known-good export: rows are checked against the resource schema only. The
 * per-write checks of a resource (for targets: hostname resolution, the published-range check
 * and the learning state) are not run, because they need one network lookup per row.
 *
 * One audit row is always written, also when the import fails partway (it records what was
 * written before the failure). It holds the before and after value of every setting changed.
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
  const keys = new Set<string>();
  settings.forEach((s, i) => {
    if (keys.has(s.key)) throw unprocessable(`settings[${i}]: duplicate key ${s.key}`);
    keys.add(s.key);
    guardAdminEmails(s.key, s.value, h);
  });
  if (total + settings.length > IMPORT_MAX_ROWS) {
    throw unprocessable(`import: ${total} rows and ${settings.length} settings exceed the import limit of ${IMPORT_MAX_ROWS}`);
  }

  const imported: Record<string, number> = {};
  const changed: { key: string; before: Json | null; after: Json }[] = [];
  let failure: unknown = null;
  try {
    for (const { name, rows } of plan) {
      const def = registry.get(name).definition;
      const asClient = { ...def, idStrategy: 'client' as const };
      imported[name] = 0;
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
        imported[name] += 1;
      }
    }
    for (const s of settings) {
      const before = await h.ctx.repos.settings.get(s.key);
      await h.ctx.repos.settings.set(s.key, s.value, s.updatedBy, s.updatedAt);
      if (JSON.stringify(before?.value ?? null) !== JSON.stringify(s.value)) changed.push({ key: s.key, before: before?.value ?? null, after: s.value });
    }
  } catch (e) {
    failure = e;
  }

  const before: Json = { exportedAt: doc.exportedAt, settings: changed.map((c) => ({ key: c.key, value: c.before })) };
  const after: Json = {
    imported,
    settings: changed.map((c) => ({ key: c.key, value: c.after })),
    ...(failure !== null ? { failed: (failure instanceof Error ? failure.message : String(failure)).slice(0, 500) } : {}),
  };
  await writeAudit(h, 'import', 'config', null, before, after);
  if (failure !== null) throw failure;
  return { imported, settings: settings.length };
}
