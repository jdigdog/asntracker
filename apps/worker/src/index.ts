/**
 * Worker entry point. Lead-owned: module registration and queue wiring only.
 */
import { MESSAGE_TYPES, type DurableClient, type MessageType, type ModuleContext, type QueueMessage, type RawStore, type WorkerModule } from '@routemon/contracts';
import { createProviders } from '@routemon/providers';
import { createRepositories, createSettingsReader } from '@routemon/storage';
import { module as admin } from './modules/admin/index';
import { module as ai } from './modules/ai/index';
import { module as api } from './modules/api/index';
import { module as bgp } from './modules/bgp/index';
import { module as collector } from './modules/collector/index';
import { module as detector } from './modules/detector/index';
import {
  adaptDurableState,
  bindingForType,
  dispatchBatch,
  durableHandler,
  errorResponse,
  jsonLogger,
  routeApi,
  runCron,
} from './runtime';

/** Registered modules. Order matters for /api routing: admin before api. */
export const MODULES: readonly WorkerModule[] = [collector, bgp, detector, admin, api, ai];

export interface Env {
  ENVIRONMENT: string;
  ACCESS_TEAM_DOMAIN: string;
  ACCESS_AUD: string;
  DB: D1Database;
  RAW: R2Bucket;
  AI: Ai;
  ASSETS: Fetcher;
  BGP_STREAM: DurableObjectNamespace;
  Q_COLLECT_REQUESTED: Queue<QueueMessage>;
  Q_SAMPLE_INGESTED: Queue<QueueMessage>;
  Q_BGP_INGESTED: Queue<QueueMessage>;
  Q_INCIDENT_OPENED: Queue<QueueMessage>;
  Q_INCIDENT_CLOSED: Queue<QueueMessage>;
  Q_DEAD_LETTER: Queue<unknown>;
}

function queueFor(env: Env, type: MessageType): Queue<QueueMessage> {
  return env[bindingForType(type) as keyof Env] as Queue<QueueMessage>;
}

function r2RawStore(bucket: R2Bucket): RawStore {
  return {
    async put(key, body, metadata) {
      await bucket.put(key, body, { httpMetadata: { contentType: 'application/json' }, customMetadata: metadata ?? {} });
    },
    async get(key) {
      const obj = await bucket.get(key);
      return obj ? obj.text() : null;
    },
  };
}

/** One Durable Object instance per name; the request goes to that instance's fetch. */
function namespaceClient(ns: DurableObjectNamespace): DurableClient {
  return { fetch: (name, request) => ns.get(ns.idFromName(name)).fetch(request) };
}

function buildContext(env: Env, waitUntil: (p: Promise<unknown>) => void): ModuleContext {
  const repos = createRepositories(env.DB);
  return {
    repos,
    settings: createSettingsReader(repos.settings),
    providers: createProviders(env as unknown as Record<string, unknown>),
    bus: {
      async send(message, options) {
        await queueFor(env, message.type).send(message, options?.delaySeconds ? { delaySeconds: options.delaySeconds } : undefined);
      },
      async sendBatch(messages) {
        for (const type of MESSAGE_TYPES) {
          const group = messages.filter((m) => m.type === type);
          for (let i = 0; i < group.length; i += 100) {
            await queueFor(env, type).sendBatch(group.slice(i, i + 100).map((body) => ({ body })));
          }
        }
      },
    },
    raw: r2RawStore(env.RAW),
    clock: { now: () => new Date() },
    log: jsonLogger({ environment: env.ENVIRONMENT }),
    config: { environment: env.ENVIRONMENT, accessTeamDomain: env.ACCESS_TEAM_DOMAIN, accessAud: env.ACCESS_AUD },
    durables: env.BGP_STREAM ? { streamListener: namespaceClient(env.BGP_STREAM) } : {},
    waitUntil,
  };
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
      return routeApi(request, MODULES, buildContext(env, (p) => ctx.waitUntil(p)));
    }
    return env.ASSETS.fetch(request);
  },

  async scheduled(controller, env, ctx): Promise<void> {
    await runCron(MODULES, buildContext(env, (p) => ctx.waitUntil(p)), new Date(controller.scheduledTime));
  },

  async queue(batch, env, ctx): Promise<void> {
    const mctx = buildContext(env, (p) => ctx.waitUntil(p));
    await dispatchBatch(batch, MODULES, mctx, async (body, reason) => {
      await env.Q_DEAD_LETTER.send({ queue: batch.queue, reason, body });
    });
  },
} satisfies ExportedHandler<Env, unknown>;

/** BGP stream listener slot. Behaviour comes from the module that claims `streamListener`. */
export class BgpStreamListener {
  constructor(
    private readonly state: DurableObjectState,
    private readonly env: Env,
  ) {}

  private context(): ModuleContext {
    return buildContext(this.env, (p) => this.state.waitUntil(p));
  }

  async fetch(request: Request): Promise<Response> {
    const handler = durableHandler(MODULES, 'streamListener');
    if (!handler?.fetch) return errorResponse(501, 'not_implemented', 'stream listener not implemented');
    return handler.fetch(request, adaptDurableState(this.state), this.context());
  }

  async alarm(): Promise<void> {
    const handler = durableHandler(MODULES, 'streamListener');
    if (handler?.alarm) await handler.alarm(adaptDurableState(this.state), this.context());
  }
}
