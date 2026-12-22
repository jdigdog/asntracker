import { SETTING_KEYS, SettingsSchema, parseSetting, type SettingKey, type Settings, type SettingsReader, type SettingsRepository } from '@routemon/contracts';

/** Called when a stored value of a key that has a default is invalid and the default is used. */
export type InvalidSettingHandler = (key: SettingKey, value: unknown, error: string) => void;

const defaultOnInvalid: InvalidSettingHandler = (key, value, error) =>
  console.warn(JSON.stringify({ level: 'warn', message: 'settings: invalid value replaced by default', key, value, error }));

/** The key's schema default, or undefined when the key is required. */
function defaultFor(key: SettingKey): { value: unknown } | undefined {
  const r = SettingsSchema.shape[key].safeParse(undefined);
  return r.success ? { value: r.data } : undefined;
}

const issues = (e: { issues: { path: PropertyKey[]; message: string }[] }) => e.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');

/**
 * Validated settings view. Reads all rows once per reader; create one reader per invocation
 * so admin edits take effect on the next tick.
 *
 * Required keys (no schema default) must be present and valid, or every read throws. A key with
 * a default never stops the reader: when its row is missing or invalid the default is used, and
 * an invalid value is reported through `onInvalid`. This keeps a hand-written D1 row (for
 * example the first access.admin_emails) from taking every module down.
 */
export function createSettingsReader(repo: SettingsRepository, onInvalid: InvalidSettingHandler = defaultOnInvalid): SettingsReader {
  let cached: Promise<Settings> | null = null;
  const warned = new Set<SettingKey>();

  const tolerant = (key: SettingKey, value: unknown): { ok: true; value: unknown } | { ok: false; error: string } => {
    const r = SettingsSchema.shape[key].safeParse(value);
    if (r.success) return { ok: true, value: r.data };
    const d = defaultFor(key);
    if (d) {
      if (!warned.has(key)) {
        warned.add(key);
        onInvalid(key, value, issues(r.error));
      }
      return { ok: true, value: d.value };
    }
    return { ok: false, error: `${key}: ${issues(r.error)}` };
  };

  const all = () => {
    cached ??= repo.getAll().then((rows) => {
      const stored = new Map(rows.map((r) => [r.key, r.value]));
      const values: Record<string, unknown> = {};
      const errors: string[] = [];
      for (const key of SETTING_KEYS) {
        const r = tolerant(key, stored.get(key));
        if (r.ok) values[key] = r.value;
        else errors.push(r.error);
      }
      if (errors.length > 0) {
        cached = null;
        throw new Error(`settings invalid or incomplete: ${errors.join('; ')}`);
      }
      return values as Settings;
    });
    return cached;
  };

  return {
    all,
    async get<K extends SettingKey>(key: K): Promise<Settings[K]> {
      if (cached) return (await cached)[key];
      const row = await repo.get(key);
      const r = tolerant(key, row?.value);
      if (r.ok) return r.value as Settings[K];
      if (!row) throw new Error(`setting ${key} is not set`);
      return parseSetting(key, row.value);
    },
  };
}
