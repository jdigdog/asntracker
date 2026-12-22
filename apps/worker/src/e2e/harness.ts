import {
  queueStem,
  type BgpStreamProvider,
  type BgpUpdateInput,
  type Clock,
  type DurableState,
  type Logger,
  type MessageBus,
  type ModuleContext,
  type Providers,
  type QueueMessage,
  type RawStore,
  type RuntimeConfig,
  type SqlDatabase,
  type StreamFilter,
  type StreamHandlers,
  type StreamSubscription,
  type WorkerModule,
} from '@routemon/contracts';
import { dispatchBatch, durableHandler, namespaceClient, runCron, type DurableNamespaceLike, type QueueMessageLike } from '../runtime';
import { composeContext } from '../runtime-context';

/**
 * End-to-end harness: the worker's wiring (runtime.ts, runtime-context.ts, the registered
 * modules) driven without workerd. Queues, the Durable Object namespace and alarms are
 * simulated in memory; providers are fakes supplied by the test. Lead-owned, test support only
 * (it holds no feature logic and no campaign data).
 */

/** Deployed queue name for a message type, as in wrangler.toml. */
export const queueName = (type: QueueMessage['type'], environment: string) => `routemon-${queueStem(type)}-${environment}`;

/**
 * Queues in memory. Messages sent through `bus` wait in their queue until `drain` delivers them
 * through runtime.dispatchBatch, in batches like the consumer settings, until every queue is
 * empty. Retried and dead-lettered messages are recorded; a test expects none of either.
 */
export class QueueSim {
  /** Every message ever sent, in order. */
  readonly sent: QueueMessage[] = [];
  /** Every message acked after delivery, in order. */
  readonly delivered: QueueMessage[] = [];
  readonly retried: { message: unknown; delaySeconds: number | undefined }[] = [];
  readonly deadLetters: { body: unknown; reason: string }[] = [];
  private readonly pending = new Map<string, QueueMessage[]>();
  private seq = 0;

  constructor(
    private readonly environment: string,
    private readonly batchSize = 50,
  ) {}

  readonly bus: MessageBus = {
    send: async (message) => this.enqueue(message),
    sendBatch: async (messages) => {
      for (const m of messages) this.enqueue(m);
    },
  };

  private enqueue(message: QueueMessage): void {
    // Queues carry JSON: the consumer sees a structured clone, never the sender's object.
    const body = JSON.parse(JSON.stringify(message)) as QueueMessage;
    this.sent.push(body);
    const q = queueName(message.type, this.environment);
    const list = this.pending.get(q) ?? [];
    list.push(body);
    this.pending.set(q, list);
  }

  ofType<T extends QueueMessage['type']>(type: T): Extract<QueueMessage, { type: T }>[] {
    return this.sent.filter((m): m is Extract<QueueMessage, { type: T }> => m.type === type);
  }

  get size(): number {
    let n = 0;
    for (const l of this.pending.values()) n += l.length;
    return n;
  }

  /** Delivers until every queue is empty. Each batch gets a fresh context, like a queue invocation. */
  async drain(modules: readonly WorkerModule[], newContext: () => ModuleContext): Promise<void> {
    for (let guard = 0; this.size > 0; guard++) {
      if (guard > 10_000) throw new Error('queues did not drain');
      for (const [queue, list] of this.pending) {
        if (list.length === 0) continue;
        const bodies = list.splice(0, this.batchSize);
        const messages = bodies.map((body, i) => this.wrap(body, i));
        await dispatchBatch({ queue, messages }, modules, newContext(), async (body, reason) => {
          this.deadLetters.push({ body, reason });
        });
        messages.forEach((m, i) => {
          if (m.acked) this.delivered.push(bodies[i]!);
        });
      }
    }
  }

  private wrap(body: QueueMessage, i: number): QueueMessageLike & { acked: boolean } {
    const m = {
      id: `q-${++this.seq}-${i}`,
      body,
      attempts: 1,
      acked: false,
      ack: () => {
        m.acked = true;
      },
      retry: (o?: { delaySeconds?: number }) => {
        this.retried.push({ message: body, delaySeconds: o?.delaySeconds });
      },
    };
    return m;
  }
}

/** In-memory Durable Object state with an alarm the harness fires when the clock passes it. */
export interface FakeState extends DurableState {
  readonly data: Map<string, unknown>;
  alarm: number | null;
}

export function fakeState(id: string): FakeState {
  const data = new Map<string, unknown>();
  const state: FakeState = {
    id,
    data,
    alarm: null,
    storage: {
      get: async <T>(key: string) => data.get(key) as T | undefined,
      put: async <T>(key: string, value: T) => {
        data.set(key, value);
      },
      delete: async (key: string) => data.delete(key),
      getAlarm: async () => state.alarm,
      setAlarm: async (t: number | Date) => {
        state.alarm = typeof t === 'number' ? t : t.getTime();
      },
      deleteAlarm: async () => {
        state.alarm = null;
      },
    },
  };
  return state;
}

/**
 * A DurableObjectNamespace whose objects behave like index.ts's BgpStreamListener class: each
 * request goes to the handler of the module that claims the `streamListener` slot, with that
 * object's state and a fresh context. Object ids carry `scope`, so tests sharing the module's
 * in-isolate sessions never reach each other's objects.
 */
export class FakeListenerNamespace implements DurableNamespaceLike {
  readonly states = new Map<string, FakeState>();
  readonly requests: { name: string; method: string; path: string; body: unknown }[] = [];

  constructor(
    private readonly modules: readonly WorkerModule[],
    private readonly newContext: () => ModuleContext,
    private readonly scope: string,
  ) {}

  private handler() {
    const h = durableHandler(this.modules, 'streamListener');
    if (!h) throw new Error('no module claims the streamListener slot');
    return h;
  }

  stateFor(name: string): FakeState {
    const id = `${this.scope}:${name}`;
    let s = this.states.get(id);
    if (!s) {
      s = fakeState(id);
      this.states.set(id, s);
    }
    return s;
  }

  idFromName(name: string): unknown {
    return name;
  }

  get(id: never): { fetch(request: Request): Promise<Response> } {
    const name = String(id);
    return {
      fetch: async (request: Request) => {
        let body: unknown = null;
        if (request.method !== 'GET') body = await request.clone().json().catch(() => null);
        this.requests.push({ name, method: request.method, path: new URL(request.url).pathname, body });
        const h = this.handler();
        if (!h.fetch) return new Response('not implemented', { status: 501 });
        return h.fetch(request, this.stateFor(name), this.newContext());
      },
    };
  }

  /** Fires every alarm due at `now`, like the runtime would. Returns how many fired. */
  async fireAlarms(now: number): Promise<number> {
    let fired = 0;
    for (const s of this.states.values()) {
      if (s.alarm === null || s.alarm > now) continue;
      s.alarm = null;
      const h = this.handler();
      if (h.alarm) await h.alarm(s, this.newContext());
      fired += 1;
    }
    return fired;
  }

  client() {
    return namespaceClient(this);
  }
}

/** A stream provider that records subscriptions and lets the test push updates. */
export class FakeStream implements BgpStreamProvider {
  readonly key = 'fake-stream';
  readonly subscriptions: { filter: StreamFilter; handlers: StreamHandlers; closed: boolean }[] = [];

  async subscribe(filter: StreamFilter, handlers: StreamHandlers): Promise<StreamSubscription> {
    const sub = { filter, handlers, closed: false };
    this.subscriptions.push(sub);
    return {
      close: async () => {
        sub.closed = true;
      },
    };
  }

  parseMessage(): BgpUpdateInput[] {
    return [];
  }

  /** The open subscription, if any. */
  get open() {
    return this.subscriptions.find((s) => !s.closed) ?? null;
  }

  async push(updates: BgpUpdateInput[]): Promise<void> {
    const sub = this.open;
    if (!sub) throw new Error('no open stream subscription');
    await sub.handlers.onUpdates(updates);
  }
}

/** One simulated deployment: the context composition of index.ts over in-memory parts. */
export interface Deployment {
  queues: QueueSim;
  namespace: FakeListenerNamespace;
  pending: Promise<unknown>[];
  newContext(): ModuleContext;
  /** One cron invocation at `at`, then its waitUntil work, then the queues drained. */
  cron(at: Date): Promise<void>;
  drain(): Promise<void>;
}

export function deployment(parts: {
  modules: readonly WorkerModule[];
  db: SqlDatabase;
  providers: Providers;
  raw: RawStore;
  clock: Clock;
  log: Logger;
  config: RuntimeConfig;
  /** Scope for Durable Object ids, unique per test. */
  scope: string;
}): Deployment {
  const queues = new QueueSim(parts.config.environment);
  const pending: Promise<unknown>[] = [];
  let namespace: FakeListenerNamespace;
  const newContext = (): ModuleContext =>
    composeContext({
      db: parts.db,
      providers: parts.providers,
      bus: queues.bus,
      raw: parts.raw,
      clock: parts.clock,
      log: parts.log,
      config: parts.config,
      durables: { streamListener: namespace.client() },
      waitUntil: (p) => {
        pending.push(p);
      },
    });
  namespace = new FakeListenerNamespace(parts.modules, newContext, parts.scope);
  const settle = async () => {
    while (pending.length > 0) await Promise.all(pending.splice(0));
  };
  const drain = async () => {
    await settle();
    await queues.drain(parts.modules, newContext);
    await settle();
  };
  return {
    queues,
    namespace,
    pending,
    newContext,
    async cron(at) {
      await runCron(parts.modules, newContext(), at);
      await drain();
    },
    drain,
  };
}
