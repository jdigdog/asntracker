import type { Clock, DurableClient, DurableSlot, Logger, MessageBus, ModuleContext, Providers, RawStore, RuntimeConfig, SqlDatabase } from '@routemon/contracts';
import { createRepositories, createSettingsReader } from '@routemon/storage';

/**
 * Composes the ModuleContext every entry point hands to modules. Lead-owned, like index.ts.
 * index.ts calls it with the real bindings; the end-to-end tests call it with an in-memory
 * database and fake providers, so both go through the same composition.
 */
export interface ContextParts {
  db: SqlDatabase;
  providers: Providers;
  bus: MessageBus;
  raw: RawStore;
  clock: Clock;
  log: Logger;
  config: RuntimeConfig;
  durables: Partial<Record<DurableSlot, DurableClient>>;
  waitUntil(promise: Promise<unknown>): void;
}

export function composeContext(parts: ContextParts): ModuleContext {
  const repos = createRepositories(parts.db);
  const { log } = parts;
  return {
    repos,
    settings: createSettingsReader(repos.settings, (key, value, error) => log.warn('settings: invalid value replaced by default', { key, value, error })),
    providers: parts.providers,
    bus: parts.bus,
    raw: parts.raw,
    clock: parts.clock,
    log,
    config: parts.config,
    durables: parts.durables,
    waitUntil: parts.waitUntil,
  };
}
