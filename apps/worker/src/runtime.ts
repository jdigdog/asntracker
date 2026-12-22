import {
  MESSAGE_TYPES,
  messageTypeForQueue,
  parseMessage,
  type DurableClient,
  type DurableSlot,
  type DurableState,
  type Logger,
  type MessageHandlers,
  type MessageType,
  type ModuleContext,
  type QueueMessage,
  type WorkerModule,
} from '@routemon/contracts';

/**
 * Wiring between Cloudflare entry points and modules. Lead-owned, like index.ts. Contains no
 * feature logic: it validates messages, routes them to registered handlers and isolates
 * module failures.
 */

/** Minimal views of the runtime objects, so wiring is testable outside workerd. */
export interface QueueMessageLike {
  readonly id: string;
  readonly body: unknown;
  readonly attempts: number;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
}

export interface QueueBatchLike {
  readonly queue: string;
  readonly messages: readonly QueueMessageLike[];
}

export function jsonLogger(base: Record<string, unknown> = {}): Logger {
  const at = (level: string) => (message: string, fields?: Record<string, unknown>) => {
    const line = JSON.stringify({ level, message, ...base, ...fields, at: new Date().toISOString() });
    if (level === 'error') console.error(line);
    else if (level === 'warn') console.warn(line);
    else console.log(line);
  };
  return { debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') };
}

export function bindingForType(type: MessageType): string {
  return 'Q_' + type.toUpperCase().replace('.', '_');
}

export function handlersFor<T extends MessageType>(modules: readonly WorkerModule[], type: T) {
  return modules.flatMap((m) => {
    const h = (m.handlers as MessageHandlers | undefined)?.[type];
    return h ? [{ module: m.name, handle: h }] : [];
  });
}

/** Exponential backoff for retries, capped at 5 minutes. */
export const retryDelaySeconds = (attempts: number) => Math.min(300, 2 ** Math.max(0, attempts) * 5);

/**
 * Validates and dispatches one queue batch. Invalid messages are acked and handed to
 * `deadLetter`; a handler failure retries the message with backoff.
 */
export async function dispatchBatch(
  batch: QueueBatchLike,
  modules: readonly WorkerModule[],
  ctx: ModuleContext,
  deadLetter: (body: unknown, reason: string) => Promise<void>,
): Promise<void> {
  const expected = messageTypeForQueue(batch.queue);
  for (const msg of batch.messages) {
    const parsed = parseMessage(msg.body);
    if (!parsed.ok || (expected !== null && parsed.message.type !== expected)) {
      const reason = parsed.ok ? `message type ${parsed.message.type} on queue ${batch.queue}` : parsed.error;
      ctx.log.error('queue message rejected', { queue: batch.queue, reason });
      await deadLetter(msg.body, reason);
      msg.ack();
      continue;
    }
    const message: QueueMessage = parsed.message;
    const handlers = handlersFor(modules, message.type);
    if (handlers.length === 0) {
      ctx.log.debug('no handler registered', { type: message.type });
      msg.ack();
      continue;
    }
    try {
      for (const h of handlers) await (h.handle as (m: QueueMessage, c: ModuleContext) => Promise<void>)(message, ctx);
      msg.ack();
    } catch (e) {
      ctx.log.error('handler failed', { type: message.type, id: message.id, error: String(e), attempts: msg.attempts });
      msg.retry({ delaySeconds: retryDelaySeconds(msg.attempts) });
    }
  }
}

/** Runs every module's cron hook; one module failing does not stop the others. */
export async function runCron(modules: readonly WorkerModule[], ctx: ModuleContext, at: Date): Promise<void> {
  const results = await Promise.allSettled(modules.filter((m) => m.onCron).map((m) => m.onCron!(ctx, at).then(() => m.name)));
  for (const r of results) if (r.status === 'rejected') ctx.log.error('cron hook failed', { error: String(r.reason) });
}

export function errorResponse(status: number, code: string, message: string): Response {
  return new Response(JSON.stringify({ error: { code, message } }), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

/** Offers an /api/* request to each module in order; the first non-null response wins. */
export async function routeApi(request: Request, modules: readonly WorkerModule[], ctx: ModuleContext): Promise<Response> {
  for (const m of modules) {
    if (!m.fetch) continue;
    try {
      const res = await m.fetch(request, ctx);
      if (res) return res;
    } catch (e) {
      ctx.log.error('request handler failed', { module: m.name, error: String(e) });
      return errorResponse(500, 'internal', 'internal error');
    }
  }
  return errorResponse(404, 'not_found', 'no such route');
}

export function durableHandler(modules: readonly WorkerModule[], slot: DurableSlot) {
  const owners = modules.filter((m) => m.durable?.[slot]);
  if (owners.length > 1) throw new Error(`durable slot ${slot} claimed by ${owners.map((m) => m.name).join(', ')}`);
  return owners[0]?.durable?.[slot] ?? null;
}

/** Minimal view of a DurableObjectNamespace. */
export interface DurableNamespaceLike {
  idFromName(name: string): unknown;
  get(id: never): { fetch(request: Request): Promise<Response> };
}

/** One Durable Object instance per name; the request goes to that instance's fetch. */
export function namespaceClient(ns: DurableNamespaceLike): DurableClient {
  return { fetch: (name, request) => ns.get(ns.idFromName(name) as never).fetch(request) };
}

export function adaptDurableState(state: {
  id: { toString(): string };
  storage: DurableState['storage'];
}): DurableState {
  return { id: state.id.toString(), storage: state.storage };
}

export { MESSAGE_TYPES };
