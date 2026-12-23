import {
  RateLimitedError,
  type BgpPollProvider,
  type BgpStateInput,
  type BgpStreamProvider,
  type BgpUpdateInput,
  type DurableState,
  type RoutesContext,
  type StreamFilter,
  type StreamHandlers,
  type StreamSubscription,
} from '@routemon/contracts';
import type { TimerApi } from './listener';

/**
 * Test doubles for this module's tests. They never touch the network. Defaults use
 * documentation ASNs only.
 */

const DOC_ORIGIN = 64496;

export function stateFor(prefix: string, polledAt: string, routesContext: RoutesContext, over: Partial<BgpStateInput> = {}): BgpStateInput {
  return {
    prefix,
    regionId: routesContext.regionId,
    polledAt,
    origins: [{ asn: DOC_ORIGIN, peerShare: 1 }],
    distinctPathCount: 1,
    peerCount: 1,
    collectorCount: 1,
    campaignAsnPresent: false,
    campaignAsnsSeen: [],
    rawKey: null,
    ...over,
  };
}

export class FakePollProvider implements BgpPollProvider {
  readonly key = 'fake-poll';
  readonly routeCalls: string[] = [];
  readonly withinCalls: string[] = [];
  /** Per range: announced prefixes. Default: the range alone. */
  within = new Map<string, string[]>();
  /** Per prefix: fields to override in the returned state. */
  overrides = new Map<string, Partial<BgpStateInput>>();
  /** Thrown by the next routesForPrefix calls, in order (undefined = succeed). */
  routeErrors: (Error | undefined)[] = [];
  withinErrors: (Error | undefined)[] = [];
  readonly originCalls: number[] = [];
  /** Per ASN: prefixes it originates. Default: none. */
  originated = new Map<number, string[]>();
  originErrors: (Error | undefined)[] = [];

  constructor(private readonly now: () => Date) {}

  async routesForPrefix(prefix: string, context: RoutesContext): Promise<{ state: BgpStateInput; raw: unknown }> {
    this.routeCalls.push(prefix);
    const err = this.routeErrors.shift();
    if (err) throw err;
    const state = stateFor(prefix, this.now().toISOString(), context, this.overrides.get(prefix));
    return { state, raw: { prefix, fake: true } };
  }

  async prefixesWithin(range: string): Promise<string[]> {
    this.withinCalls.push(range);
    const err = this.withinErrors.shift();
    if (err) throw err;
    return this.within.get(range) ?? [range];
  }

  async prefixesOriginatedBy(asn: number): Promise<string[]> {
    this.originCalls.push(asn);
    const err = this.originErrors.shift();
    if (err) throw err;
    return this.originated.get(asn) ?? [];
  }
}

export const rateLimited = (retryAt: string | null) => new RateLimitedError('rate limited', retryAt);

export class FakeSubscription implements StreamSubscription {
  open = true;
  constructor(
    readonly filter: StreamFilter,
    private readonly handlers: StreamHandlers,
  ) {}
  /** Delivers rows as the provider would: regionId null. */
  emit(updates: BgpUpdateInput[]): void {
    if (this.open) void this.handlers.onUpdates(updates.map((u) => ({ ...u, regionId: null })));
  }
  /** The socket drops: a gap, then a close, as the provider reports it. */
  drop(reason: string, at: string): void {
    if (!this.open) return;
    this.open = false;
    void this.handlers.onGap({ startedAt: at, reason });
    void this.handlers.onClose(reason);
  }
  async close(): Promise<void> {
    if (!this.open) return;
    this.open = false;
    await this.handlers.onClose('closed by client');
  }
}

export class FakeStreamProvider implements BgpStreamProvider {
  readonly key = 'fake-stream';
  readonly subscriptions: FakeSubscription[] = [];
  /** Number of upcoming subscribe calls that fail. */
  failNext = 0;
  attempts = 0;

  async subscribe(filter: StreamFilter, handlers: StreamHandlers): Promise<StreamSubscription> {
    this.attempts += 1;
    if (this.failNext > 0) {
      this.failNext -= 1;
      throw new Error('connection refused');
    }
    const sub = new FakeSubscription(filter, handlers);
    this.subscriptions.push(sub);
    return sub;
  }

  parseMessage(): BgpUpdateInput[] {
    return [];
  }

  get current(): FakeSubscription | undefined {
    return this.subscriptions[this.subscriptions.length - 1];
  }

  get openCount(): number {
    return this.subscriptions.filter((s) => s.open).length;
  }
}

/** Manual timers: nothing runs until the test says so. */
export function manualTimers(): TimerApi & { pending(): { ms: number }[]; runAll(): number } {
  let seq = 0;
  const tasks = new Map<number, { fn: () => void; ms: number }>();
  return {
    setTimeout(fn, ms) {
      seq += 1;
      tasks.set(seq, { fn, ms });
      return seq;
    },
    clearTimeout(h) {
      tasks.delete(h as number);
    },
    pending: () => [...tasks.values()].map((t) => ({ ms: t.ms })),
    runAll() {
      const run = [...tasks.entries()];
      tasks.clear();
      for (const [, t] of run) t.fn();
      return run.length;
    },
  };
}

/** In-memory Durable Object state. */
export function fakeDurableState(id = 'listener-1', data = new Map<string, unknown>()): DurableState & { data: Map<string, unknown>; alarmAt(): string | null } {
  let alarm: number | null = null;
  return {
    id,
    data,
    alarmAt: () => (alarm === null ? null : new Date(alarm).toISOString()),
    storage: {
      get: async <T>(key: string) => data.get(key) as T | undefined,
      put: async <T>(key: string, value: T) => {
        data.set(key, value);
      },
      delete: async (key: string) => data.delete(key),
      getAlarm: async () => alarm,
      setAlarm: async (t: number | Date) => {
        alarm = typeof t === 'number' ? t : t.getTime();
      },
      deleteAlarm: async () => {
        alarm = null;
      },
    },
  };
}
