import { MODULE_NAMES, makeMessage, type ModuleContext, type WorkerModule } from '@routemon/contracts';
import { FakeBus, captureLogger, createTestContext, createTestDb } from '@routemon/contracts/testing';
import { createRepositories, createSettingsReader } from '@routemon/storage';
import { describe, expect, it } from 'vitest';
import { MODULES } from './index';
import { listener as bgpListener } from './modules/bgp/index';
import { bindingForType, dispatchBatch, durableHandler, namespaceClient, routeApi, runCron, type QueueMessageLike } from './runtime';

function ctx(): ModuleContext & { log: ReturnType<typeof captureLogger> } {
  const repos = createRepositories(createTestDb());
  return createTestContext({ repos, settings: createSettingsReader(repos.settings), bus: new FakeBus(), log: captureLogger() }) as never;
}

function msg(body: unknown, attempts = 1) {
  const m = { id: 'q1', body, attempts, acked: false, retried: null as null | { delaySeconds?: number } } as QueueMessageLike & {
    acked: boolean;
    retried: null | { delaySeconds?: number };
  };
  m.ack = () => {
    m.acked = true;
  };
  m.retry = (o) => {
    m.retried = o ?? {};
  };
  return m;
}

const sampleMessage = makeMessage('sample.ingested', {
  id: 'sample-1',
  emittedAt: '2027-01-09T17:00:00Z',
  campaignId: 'c',
  sampleId: 1,
  targetId: 't',
  sourceId: 's',
  regionId: 'r',
  pathId: null,
});

describe('module registry', () => {
  it('registers every module exactly once', () => {
    expect(MODULES.map((m) => m.name).sort()).toEqual([...MODULE_NAMES].sort());
  });

  it('maps message types to queue bindings', () => {
    expect(bindingForType('collect.requested')).toBe('Q_COLLECT_REQUESTED');
    expect(bindingForType('incident.closed')).toBe('Q_INCIDENT_CLOSED');
  });
});

describe('dispatchBatch', () => {
  it('delivers valid messages to every registered handler and acks', async () => {
    const seen: string[] = [];
    const mods: WorkerModule[] = [
      { name: 'detector', handlers: { 'sample.ingested': async (m) => void seen.push(`d:${m.sampleId}`) } },
      { name: 'api' },
    ];
    const m = msg(sampleMessage);
    await dispatchBatch({ queue: 'routemon-sample-ingested-staging', messages: [m] }, mods, ctx(), async () => {});
    expect(seen).toEqual(['d:1']);
    expect(m.acked).toBe(true);
  });

  it('acks and dead-letters invalid or unknown-version messages', async () => {
    const dead: string[] = [];
    const bad = msg({ ...sampleMessage, version: 2 });
    const junk = msg('not json object');
    await dispatchBatch({ queue: 'routemon-sample-ingested-staging', messages: [bad, junk] }, MODULES, ctx(), async (_b, r) => {
      dead.push(r);
    });
    expect(bad.acked && junk.acked).toBe(true);
    expect(dead).toHaveLength(2);
    expect(dead[0]).toMatch(/unsupported version 2/);
  });

  it('rejects a message delivered on the wrong queue', async () => {
    const dead: string[] = [];
    const m = msg(sampleMessage);
    await dispatchBatch({ queue: 'routemon-collect-requested-staging', messages: [m] }, MODULES, ctx(), async (_b, r) => {
      dead.push(r);
    });
    expect(m.acked).toBe(true);
    expect(dead[0]).toMatch(/on queue/);
  });

  it('retries with backoff when a handler throws', async () => {
    const mods: WorkerModule[] = [{ name: 'detector', handlers: { 'sample.ingested': async () => Promise.reject(new Error('boom')) } }];
    const m = msg(sampleMessage, 3);
    await dispatchBatch({ queue: 'routemon-sample-ingested-staging', messages: [m] }, mods, ctx(), async () => {});
    expect(m.acked).toBe(false);
    expect(m.retried?.delaySeconds).toBe(40);
  });

  it('acks messages nobody handles yet', async () => {
    const m = msg(sampleMessage);
    await dispatchBatch({ queue: 'routemon-sample-ingested-staging', messages: [m] }, [], ctx(), async () => {});
    expect(m.acked).toBe(true);
  });
});

describe('runCron and routeApi', () => {
  it('runs every cron hook even when one fails', async () => {
    const ran: string[] = [];
    const c = ctx();
    const mods: WorkerModule[] = [
      { name: 'collector', onCron: async () => Promise.reject(new Error('down')) },
      { name: 'bgp', onCron: async () => void ran.push('bgp') },
    ];
    await runCron(mods, c, new Date('2027-01-09T17:00:00Z'));
    expect(ran).toEqual(['bgp']);
    expect(c.log.entries.some((e) => e.level === 'error')).toBe(true);
  });

  it('routes to the first module that answers and 404s otherwise', async () => {
    const mods: WorkerModule[] = [
      { name: 'admin', fetch: async (r) => (new URL(r.url).pathname.startsWith('/api/admin') ? new Response('admin') : null) },
      { name: 'api', fetch: async (r) => (new URL(r.url).pathname === '/api/health' ? new Response('ok') : null) },
    ];
    const c = ctx();
    expect(await (await routeApi(new Request('https://x.example.net/api/health'), mods, c)).text()).toBe('ok');
    expect(await (await routeApi(new Request('https://x.example.net/api/admin/_modules'), mods, c)).text()).toBe('admin');
    const missing = await routeApi(new Request('https://x.example.net/api/nope'), mods, c);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: { code: 'not_found', message: 'no such route' } });
  });

  it('refuses two modules claiming one durable slot', () => {
    const h = { alarm: async () => {} };
    expect(() => durableHandler([{ name: 'bgp', durable: { streamListener: h } }, { name: 'ai', durable: { streamListener: h } }], 'streamListener')).toThrow();
    expect(durableHandler(MODULES, 'streamListener')).toBe(bgpListener);
  });

  it('reaches one Durable Object per name through the namespace', async () => {
    const calls: string[] = [];
    const ns = {
      idFromName: (name: string) => `id:${name}`,
      get: (id: never) => ({ fetch: async (r: Request) => (calls.push(`${String(id)} ${new URL(r.url).pathname}`), new Response('ok')) }),
    };
    const client = namespaceClient(ns);
    const res = await client.fetch('campaign-1', new Request('https://stream-listener/arm', { method: 'POST' }));
    expect(await res.text()).toBe('ok');
    expect(calls).toEqual(['id:campaign-1 /arm']);
  });
});
