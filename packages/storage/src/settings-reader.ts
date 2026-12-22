import { SettingsSchema, parseSetting, type SettingKey, type Settings, type SettingsReader, type SettingsRepository } from '@routemon/contracts';

/**
 * Validated settings view. Reads all rows once per reader; create one reader per invocation
 * so admin edits take effect on the next tick.
 */
export function createSettingsReader(repo: SettingsRepository): SettingsReader {
  let cached: Promise<Settings> | null = null;
  const all = () => {
    cached ??= repo.getAll().then((rows) => {
      const values: Record<string, unknown> = {};
      for (const r of rows) values[r.key] = r.value;
      const parsed = SettingsSchema.safeParse(values);
      if (!parsed.success) {
        cached = null;
        throw new Error(`settings invalid or incomplete: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
      }
      return parsed.data;
    });
    return cached;
  };
  return {
    all,
    async get<K extends SettingKey>(key: K): Promise<Settings[K]> {
      if (cached) return (await cached)[key];
      const row = await repo.get(key);
      if (!row) {
        // Keys with a schema default parse from undefined; required keys throw.
        try {
          return parseSetting(key, undefined);
        } catch {
          throw new Error(`setting ${key} is not set`);
        }
      }
      return parseSetting(key, row.value);
    },
  };
}
