import type { MessageOf, MessageType } from '../messages';
import type { Repositories, SettingsReader } from '../repositories';
import type { BgpPollProvider, BgpStreamProvider } from './bgp-provider';
import type { AsnNameLookup, OriginLookup } from './enrichment';
import type { MessageBus } from './message-bus';
import type { Narrator } from './narrator';
import type { ProbeProvider } from './probe-provider';
import type { RawStore } from './raw-store';

export const MODULE_NAMES = ['collector', 'bgp', 'detector', 'api', 'admin', 'ai'] as const;
export type ModuleName = (typeof MODULE_NAMES)[number];

/** Providers available to modules. Null when a provider is not configured or not built yet. */
export interface Providers {
  probe: ProbeProvider | null;
  bgpPoll: BgpPollProvider | null;
  bgpStream: BgpStreamProvider | null;
  narrator: Narrator | null;
  /**
   * Address-to-origin lookup from a routing table, for hop enrichment. Answers may be cached
   * for minutes to hours, so callers that need the current origin of a watched prefix should
   * prefer their own BGP state.
   */
  origins: OriginLookup | null;
  /** ASN holder names, for hop enrichment and display. */
  asnNames: AsnNameLookup | null;
}

export interface Clock {
  now(): Date;
}

export interface Logger {
  debug(message: string, fields?: Record<string, unknown>): void;
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

/** Non-secret deployment configuration. */
export interface RuntimeConfig {
  environment: string;
  /** Cloudflare Access team domain and application audience, for JWT checks. */
  accessTeamDomain: string;
  accessAud: string;
}

/** Everything a module may use. Modules never see raw bindings. */
export interface ModuleContext {
  repos: Repositories;
  settings: SettingsReader;
  providers: Providers;
  bus: MessageBus;
  raw: RawStore;
  clock: Clock;
  log: Logger;
  config: RuntimeConfig;
  /**
   * Clients for the worker's Durable Object slots, keyed by slot. A slot is absent when the
   * deployment has no binding for it (for example in unit tests).
   */
  durables?: Partial<Record<DurableSlot, DurableClient>>;
  /** Extend the invocation's lifetime for background work. */
  waitUntil(promise: Promise<unknown>): void;
}

/** Subset of Durable Object state a module may use. */
export interface DurableState {
  readonly id: string;
  storage: {
    get<T>(key: string): Promise<T | undefined>;
    put<T>(key: string, value: T): Promise<void>;
    delete(key: string): Promise<boolean>;
    getAlarm(): Promise<number | null>;
    setAlarm(scheduledTime: number | Date): Promise<void>;
    deleteAlarm(): Promise<void>;
  };
}

/**
 * Client for one Durable Object slot. `name` picks the object instance (the same name always
 * reaches the same object); the request is delivered to the slot's `fetch` handler.
 */
export interface DurableClient {
  fetch(name: string, request: Request): Promise<Response>;
}

/** Behaviour of a Durable Object class exported by the worker and implemented by a module. */
export interface DurableHandler {
  fetch?(request: Request, state: DurableState, ctx: ModuleContext): Promise<Response>;
  alarm?(state: DurableState, ctx: ModuleContext): Promise<void>;
}

export type MessageHandlers = {
  [T in MessageType]?: (message: MessageOf<T>, ctx: ModuleContext) => Promise<void>;
};

/** Durable Object slots the worker exports; each is backed by at most one module. */
export const DURABLE_SLOTS = ['streamListener'] as const;
export type DurableSlot = (typeof DURABLE_SLOTS)[number];

/**
 * A module registered in apps/worker/src/index.ts. Every member is optional; an empty module
 * is valid.
 */
export interface WorkerModule {
  name: ModuleName;
  /** Called once per cron tick (every minute) with the tick time. */
  onCron?(ctx: ModuleContext, at: Date): Promise<void>;
  /** Queue message handlers. Must be idempotent on message id. */
  handlers?: MessageHandlers;
  /** Handle an /api/* request, or return null to let the next module try. */
  fetch?(request: Request, ctx: ModuleContext): Promise<Response | null>;
  durable?: Partial<Record<DurableSlot, DurableHandler>>;
}
