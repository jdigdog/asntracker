import { BgpUpdateInput, type BgpUpdateInput as Update } from '@routemon/contracts';
import { BGP_STREAM_FIXTURES, loadFixture } from '@routemon/contracts/fixtures';
import { describe, expect, it } from 'vitest';
import { ENABLE_VAR, RisLiveProvider, create, parseRisMessage, subscribeMessages, type SocketLike, type TimerApi } from './index';

type Listener = (event: never) => void;

/** In-memory socket: records what the client sends and lets the test emit events. */
class FakeSocket implements SocketLike {
  readonly sent: string[] = [];
  closedWith: { code?: number; reason?: string } | null = null;
  private listeners = new Map<string, Listener[]>();
  send(data: string) {
    this.sent.push(data);
  }
  close(code?: number, reason?: string) {
    this.closedWith = { code, reason };
  }
  addEventListener(type: string, listener: Listener) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  emit(type: string, event: unknown) {
    for (const l of this.listeners.get(type) ?? []) (l as (e: unknown) => void)(event);
  }
  message(body: unknown) {
    this.emit('message', { data: JSON.stringify(body) });
  }
}

function manualTimers() {
  const tasks: (() => void)[] = [];
  const api: TimerApi = {
    setInterval: (fn) => {
      tasks.push(fn);
      return tasks.length - 1;
    },
    clearInterval: (h) => {
      tasks[h as number] = () => {};
    },
  };
  return { api, tick: () => tasks.forEach((t) => t()) };
}

interface Ctx {
  campaignAsns: number[];
  prefixRegions: Record<string, string>;
}
const regionLookup = (ctx: Ctx) => ({ regionIdForPrefix: (p: string) => ctx.prefixRegions[p] ?? null });

describe('stream message parsing', () => {
  for (const name of ['announce', 'withdraw']) {
    it(`maps ${name}.json to the expected updates`, () => {
      const fx = loadFixture(`${BGP_STREAM_FIXTURES}/${name}.json`);
      const updates = new RisLiveProvider().parseMessage(fx.response, regionLookup(fx.context as unknown as Ctx));
      expect(updates).toEqual((fx.expected as { updates: Update[] }).updates);
      for (const u of updates) expect(BgpUpdateInput.parse(u)).toEqual(u);
    });
  }

  it('ignores non-UPDATE and malformed messages', () => {
    const ctx = { regionIdForPrefix: () => null };
    expect(parseRisMessage({ type: 'pong', data: null }, ctx)).toEqual([]);
    expect(parseRisMessage({ type: 'ris_error', data: { message: 'x' } }, ctx)).toEqual([]);
    expect(parseRisMessage({ type: 'ris_message', data: { type: 'KEEPALIVE', host: 'c', peer_asn: '1', timestamp: 1 } }, ctx)).toEqual([]);
    expect(parseRisMessage(null, ctx)).toEqual([]);
    const bad = { type: 'ris_message', data: { type: 'UPDATE', host: 'c', peer_asn: '1', timestamp: 1, withdrawals: ['not-a-prefix', '192.0.2.0/24'] } };
    expect(parseRisMessage(bad, ctx).map((u) => u.prefix)).toEqual(['192.0.2.0/24']);
  });

  it('builds one subscription per ASN in path and per range with more-specifics', () => {
    const msgs = subscribeMessages({ asnsInPath: [64501, 64500, 64500], prefixes: ['192.0.2.0/24'] }).map((m) => JSON.parse(m) as unknown);
    expect(msgs).toEqual([
      { type: 'ris_subscribe', data: { type: 'UPDATE', path: '64500' } },
      { type: 'ris_subscribe', data: { type: 'UPDATE', path: '64501' } },
      { type: 'ris_subscribe', data: { type: 'UPDATE', prefix: '192.0.2.0/24', moreSpecific: true, lessSpecific: false } },
    ]);
  });
});

describe('stream subscription', () => {
  it('replays window-stream.json: updates per message, a gap and a close at the disconnect', async () => {
    const fx = loadFixture(`${BGP_STREAM_FIXTURES}/window-stream.json`);
    const ctx = fx.context as unknown as Ctx;
    const expected = fx.expected as { updates: Update[]; gaps: { startedAt: string; reason: string }[] };
    let now = new Date('2027-01-09T17:02:00Z');
    const sockets: FakeSocket[] = [];
    const timers = manualTimers();
    const provider = new RisLiveProvider({
      connect: async () => {
        const s = new FakeSocket();
        sockets.push(s);
        return s;
      },
      now: () => now,
      timers: timers.api,
    });

    const received: Update[][] = [];
    const gaps: { startedAt: string; reason: string }[] = [];
    const closes: string[] = [];
    const handlers = {
      onUpdates: (u: Update[]) => void received.push(u),
      onGap: (g: { startedAt: string; reason: string }) => void gaps.push(g),
      onClose: (r: string) => void closes.push(r),
    };
    const filter = { asnsInPath: ctx.campaignAsns, prefixes: Object.keys(ctx.prefixRegions) };
    await provider.subscribe(filter, handlers);
    expect(sockets[0]!.sent.map((m) => (JSON.parse(m) as { type: string }).type)).toEqual(Array(5).fill('ris_subscribe'));

    for (const item of fx.response as Record<string, unknown>[]) {
      if (item._marker === 'disconnect') {
        now = new Date(item.at as string);
        sockets[sockets.length - 1]!.emit('close', { code: 1006, reason: 'disconnect' });
        await provider.subscribe(filter, handlers);
        continue;
      }
      sockets[sockets.length - 1]!.message(item);
    }
    await Promise.resolve();

    // The provider does not de-duplicate; the duplicate message arrives twice and storage drops it.
    const flat = received.flat();
    expect(flat).toHaveLength(expected.updates.length + 2);
    const unique = [...new Map(flat.map((u) => [u.messageKey, u])).values()];
    const lookup = regionLookup(ctx);
    expect(unique.map((u) => ({ ...u, regionId: lookup.regionIdForPrefix(u.prefix) }))).toEqual(expected.updates);
    expect(flat.every((u) => u.regionId === null)).toBe(true);
    const instant = (g: { startedAt: string; reason: string }) => ({ ...g, startedAt: Date.parse(g.startedAt) });
    expect(gaps.map(instant)).toEqual(expected.gaps.map(instant));
    expect(closes).toEqual(['disconnect']);
    expect(sockets).toHaveLength(2);
  });

  it('pings while alive and reports an idle socket as a gap', async () => {
    let now = new Date('2027-01-09T17:00:00Z');
    const socket = new FakeSocket();
    const timers = manualTimers();
    const provider = new RisLiveProvider({ connect: async () => socket, now: () => now, timers: timers.api, idleMs: 60_000 });
    const gaps: string[] = [];
    const starts: string[] = [];
    const closes: string[] = [];
    await provider.subscribe(
      { asnsInPath: [64500], prefixes: [] },
      { onUpdates: () => {}, onGap: (g) => void (gaps.push(g.reason), starts.push(g.startedAt)), onClose: (r) => void closes.push(r) },
    );
    timers.tick();
    expect(socket.sent.at(-1)).toBe(JSON.stringify({ type: 'ping' }));
    now = new Date('2027-01-09T17:02:00Z');
    timers.tick();
    expect(gaps).toEqual(['no message for 60 s']);
    // The gap starts when the socket last heard anything, not when the idle check noticed.
    expect(starts).toEqual(['2027-01-09T17:00:00.000Z']);
    expect(closes).toHaveLength(1);
    expect(socket.closedWith?.reason).toBe('idle');
  });

  it('close() by the client is not a gap; a socket error is', async () => {
    const socket = new FakeSocket();
    const provider = new RisLiveProvider({ connect: async () => socket, timers: manualTimers().api });
    const gaps: string[] = [];
    const closes: string[] = [];
    const h = { onUpdates: () => {}, onGap: (g: { reason: string }) => void gaps.push(g.reason), onClose: (r: string) => void closes.push(r) };
    const sub = await provider.subscribe({ asnsInPath: [], prefixes: [] }, h);
    await sub.close();
    socket.emit('close', { code: 1000 });
    expect(gaps).toEqual([]);
    expect(closes).toEqual(['closed by client']);

    const s2 = new FakeSocket();
    const p2 = new RisLiveProvider({ connect: async () => s2, timers: manualTimers().api });
    await p2.subscribe({ asnsInPath: [], prefixes: [] }, h);
    s2.emit('error', { message: 'reset' });
    expect(gaps).toEqual(['socket error: reset']);
  });

  it('a connect that never answers times out', async () => {
    const provider = new RisLiveProvider({ connect: () => new Promise(() => {}), connectTimeoutMs: 10, timers: manualTimers().api });
    await expect(provider.subscribe({ asnsInPath: [], prefixes: [] }, { onUpdates: () => {}, onGap: () => {}, onClose: () => {} })).rejects.toThrow(/no answer/);
  });

  it('create is off without a deployed environment, and can be switched off', () => {
    expect(create({})).toBeNull();
    expect(create({ ENVIRONMENT: 'staging', [ENABLE_VAR]: 'false' })).toBeNull();
    expect(create({ ENVIRONMENT: 'staging' })?.key).toBe('ris-live');
  });
});
