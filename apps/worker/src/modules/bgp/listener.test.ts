import { readFileSync } from 'node:fs';
import { parseMessage, regionModes, type BgpUpdateInput, type Region, type Repositories } from '@routemon/contracts';
import { BGP_STREAM_FIXTURES, loadFixture } from '@routemon/contracts/fixtures';
import { NO_PROVIDERS, captureLogger, createTestContext, createTestDb, fixedClock, FakeBus } from '@routemon/contracts/testing';
import { MAX_UPDATE_BATCH, createRepositories, createSettingsReader, loadSeed } from '@routemon/storage';
import { beforeEach, describe, expect, it } from 'vitest';
import { DEFAULTS, createStreamListener, inDailyRun, nextListenStart, shouldListen, type StreamListener } from './listener';
import { FakeStreamProvider, fakeDurableState, manualTimers } from './testing';

const SEED = JSON.parse(readFileSync(new URL('../../../../../seed/campaign-1.json', import.meta.url), 'utf8')) as {
  campaign: { id: string; published_ranges: { prefix: string }[] };
  regions: { asn: number }[];
};
const CAMPAIGN = SEED.campaign.id;
const SEOUL = `${CAMPAIGN}:ap-northeast-2`;

interface Harness {
  repos: Repositories;
  stream: FakeStreamProvider;
  clock: ReturnType<typeof fixedClock>;
  bus: FakeBus;
  timers: ReturnType<typeof manualTimers>;
  state: ReturnType<typeof fakeDurableState>;
  listener: StreamListener;
  ctx: ReturnType<typeof createTestContext>;
  arm(): Promise<Response>;
  alarm(at?: string): Promise<void>;
  settle(): Promise<void>;
}

async function harness(start: string, opts: { maxBatch?: number; maxBuffer?: number; dailyRuns?: string[] } = {}): Promise<Harness> {
  const db = createTestDb();
  let n = 0;
  const repos = createRepositories(db, { newId: () => `gap-${++n}` });
  await loadSeed(repos, SEED, { now: '2026-12-18T00:00:00Z' });
  // Window tests run with daily pre-window runs off unless a test asks for them.
  await repos.settings.set('bgp.stream.daily_runs_utc', opts.dailyRuns ?? [], 'test', '2026-12-18T00:00:00Z');
  const clock = fixedClock(start);
  const stream = new FakeStreamProvider();
  const bus = new FakeBus();
  const timers = manualTimers();
  const state = fakeDurableState();
  const { dailyRuns: _dailyRuns, ...listenerOpts } = opts;
  const listener = createStreamListener({ timers, ...listenerOpts });
  const ctx = createTestContext({
    repos,
    settings: createSettingsReader(repos.settings),
    providers: { ...NO_PROVIDERS, bgpStream: stream },
    bus,
    clock,
    log: captureLogger(),
  });
  const h: Harness = {
    repos,
    stream,
    clock,
    bus,
    timers,
    state,
    listener,
    ctx,
    arm: () =>
      listener.fetch!(new Request('https://stream-listener/arm', { method: 'POST', body: JSON.stringify({ campaignId: CAMPAIGN }) }), state, ctx),
    async alarm(at) {
      if (at) clock.set(at);
      await listener.alarm!(state, ctx);
    },
    async settle() {
      for (let i = 0; i < 3; i++) {
        await new Promise((r) => setTimeout(r, 0));
        await listener.settle(state.id);
      }
    },
  };
  return h;
}

async function watch(repos: Repositories, prefixRegions: Record<string, string>) {
  for (const [prefix, regionId] of Object.entries(prefixRegions)) {
    await repos.watchedPrefixes.upsert({
      campaignId: CAMPAIGN,
      prefix,
      parentRange: '52.129.96.0/20',
      regionId,
      origin: 'discovered',
      firstSeenAt: '2026-12-18T00:00:00Z',
      lastSeenAt: '2026-12-18T00:00:00Z',
      active: true,
    });
  }
}

const row = (messageKey: string, observedAt: string): BgpUpdateInput => ({
  messageKey,
  observedAt,
  collector: 'rrc00',
  peerAsn: 3356,
  peerAddress: null,
  prefix: '52.129.96.0/24',
  kind: 'announce',
  asPath: [3356, 16509],
  regionId: null,
});

const strip = ({ id: _id, ...rest }: { id: number } & BgpUpdateInput) => rest;
const allUpdates = (repos: Repositories, prefix: string) =>
  repos.bgpUpdates.listForPrefix(prefix, { from: '2027-01-01T00:00:00Z', to: '2027-02-01T00:00:00Z' }).then((p) => p.items);

describe('stream listener: fixture replay through the Durable Object', () => {
  it('window-stream.json yields the expected rows, one gap and bgp.ingested messages', async () => {
    const fx = loadFixture(`${BGP_STREAM_FIXTURES}/window-stream.json`);
    const ctxFx = fx.context as { prefixRegions: Record<string, string> };
    const expected = fx.expected as { updates: BgpUpdateInput[]; gaps: { startedAt: string; reason: string }[] };
    const h = await harness('2027-01-09T17:02:00Z');
    await watch(h.repos, ctxFx.prefixRegions);

    expect((await h.arm()).status).toBe(200);
    expect(h.stream.current?.filter.prefixes).toEqual(SEED.campaign.published_ranges.map((r) => r.prefix).sort());

    // The stream provider parses each message; here each raw message is replaced by the rows
    // the fixture expects for it (matched by host:id), delivered as the provider delivers them.
    for (const item of fx.response as Record<string, unknown>[]) {
      if (item._marker === 'disconnect') {
        h.clock.set(item.at as string);
        h.stream.current!.drop('disconnect', item.at as string);
        await h.settle();
        expect(h.timers.runAll()).toBeGreaterThan(0); // flush timer and reconnect back-off
        await h.settle();
        continue;
      }
      const data = item.data as { host?: string; id?: string } | null;
      if (item.type !== 'ris_message' || !data) continue;
      h.stream.current!.emit(expected.updates.filter((u) => u.messageKey.startsWith(`${data.host}:${data.id}:`)));
    }
    await h.alarm('2027-01-09T17:05:00Z');
    await h.settle();

    const rows = [...(await allUpdates(h.repos, '52.129.96.0/24')), ...(await allUpdates(h.repos, '52.129.97.0/24'))];
    expect(rows.map(strip).sort((a, b) => a.messageKey.localeCompare(b.messageKey))).toEqual(
      [...expected.updates].sort((a, b) => a.messageKey.localeCompare(b.messageKey)),
    );

    const gaps = await h.repos.coverageGaps.listForRange({ from: '2027-01-09T00:00:00Z', to: '2027-01-10T00:00:00Z' }, 'stream');
    expect(gaps.map((g) => ({ startedAt: g.startedAt, reason: g.reason }))).toEqual(expected.gaps);
    expect(gaps[0]!.endedAt).toBe('2027-01-09T17:03:05.000Z');

    const msgs = h.bus.ofType('bgp.ingested');
    expect(msgs.length).toBeGreaterThanOrEqual(2);
    for (const m of msgs) {
      expect(parseMessage(m).ok).toBe(true);
      expect(m).toMatchObject({ kind: 'updates', campaignId: CAMPAIGN, regionId: SEOUL });
    }
    expect(msgs.flatMap((m) => m.updateIds!).sort()).toEqual(rows.map((r) => r.id).sort());
    expect(new Set(msgs.map((m) => m.id)).size).toBe(msgs.length);
  });
});

describe('stream listener: resilience', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await harness('2027-01-09T17:00:00Z');
    await h.arm();
  });

  it('a forced socket drop writes a gap row and reconnects with back-off', async () => {
    expect(h.stream.openCount).toBe(1);
    h.clock.set('2027-01-09T17:10:00Z');
    h.stream.current!.drop('socket closed (code 1006)', '2027-01-09T17:10:00.000Z');
    await h.settle();
    let gap = await h.repos.coverageGaps.openGap('stream');
    expect(gap).toMatchObject({ startedAt: '2027-01-09T17:10:00.000Z', reason: 'socket closed (code 1006)', endedAt: null });
    expect(h.timers.pending()).toEqual([{ ms: DEFAULTS.backoffBaseMs }]);

    // The first reconnect fails, the second succeeds after a doubled delay.
    h.stream.failNext = 1;
    h.clock.set('2027-01-09T17:10:01Z');
    h.timers.runAll();
    await h.settle();
    expect(h.timers.pending()).toEqual([{ ms: DEFAULTS.backoffBaseMs * 2 }]);
    expect(await h.repos.coverageGaps.openGap('stream')).toMatchObject({ id: gap!.id });

    h.clock.set('2027-01-09T17:10:03Z');
    h.timers.runAll();
    await h.settle();
    expect(h.stream.openCount).toBe(1);
    expect(h.stream.subscriptions).toHaveLength(2);
    expect(await h.repos.coverageGaps.openGap('stream')).toBeNull();
    gap = (await h.repos.coverageGaps.listForRange({ from: '2027-01-09T17:00:00Z', to: '2027-01-09T18:00:00Z' }, 'stream'))[0]!;
    expect(gap.endedAt).toBe('2027-01-09T17:10:03.000Z');

    // After a connection that stayed up, the back-off starts again from the base delay.
    h.clock.set('2027-01-09T17:20:00Z');
    h.stream.current!.drop('again', '2027-01-09T17:20:00.000Z');
    await h.settle();
    expect(h.timers.pending()).toEqual([{ ms: DEFAULTS.backoffBaseMs }]);
  });

  it('a server that accepts and then drops the socket at once gets a growing back-off', async () => {
    const delays: number[] = [];
    for (let i = 0; i < 4; i++) {
      h.stream.current!.drop('accepted then closed', h.clock.now().toISOString());
      await h.settle();
      const [pending] = h.timers.pending();
      delays.push(pending!.ms);
      h.clock.set(new Date(h.clock.now().getTime() + pending!.ms).toISOString());
      h.timers.runAll();
      await h.settle();
    }
    expect(delays).toEqual([1, 2, 4, 8].map((k) => k * DEFAULTS.backoffBaseMs));
  });

  it('updates arriving reset the back-off even on a short connection', async () => {
    h.stream.current!.drop('first', '2027-01-09T17:00:00.000Z');
    await h.settle();
    h.timers.runAll();
    await h.settle();
    h.stream.current!.emit([row('rrc00:x:52.129.96.0/24:announce', '2027-01-09T17:00:01.000Z')]);
    h.stream.current!.drop('second', '2027-01-09T17:00:02.000Z');
    await h.settle();
    expect(h.timers.pending()).toContainEqual({ ms: DEFAULTS.backoffBaseMs });
  });

  it('a buffer overflow records a closed gap covering only the dropped rows', async () => {
    h = await harness('2027-01-09T17:00:00Z', { maxBuffer: 5 });
    await h.arm();
    await h.settle();
    h.repos.bgpUpdates.insertBatch = async () => {
      throw new Error('D1 unavailable');
    };
    h.stream.current!.emit(Array.from({ length: 8 }, (_, i) => row(`c:${i}:52.129.96.0/24:announce`, `2027-01-09T17:01:0${i}.000Z`)));
    await h.settle();
    const gaps = await h.repos.coverageGaps.listForRange({ from: '2027-01-09T17:00:00Z', to: '2027-01-09T18:00:00Z' }, 'stream');
    expect(gaps).toEqual([
      expect.objectContaining({ startedAt: '2027-01-09T17:01:00.000Z', endedAt: '2027-01-09T17:01:02.000Z', reason: 'buffer overflow: 3 updates dropped' }),
    ]);
    expect(await h.repos.coverageGaps.openGap('stream')).toBeNull();
  });

  it('rows that cannot be stored at stop are recorded as a gap, not lost silently', async () => {
    h.repos.bgpUpdates.insertBatch = async () => {
      throw new Error('D1 unavailable');
    };
    h.stream.current!.emit([row('c:1:52.129.96.0/24:announce', '2027-01-09T19:59:00.000Z'), row('c:2:52.129.96.0/24:announce', '2027-01-09T19:59:30.000Z')]);
    await h.settle();
    await h.alarm('2027-01-10T01:00:00Z'); // after the last 9 January window plus margin
    await h.settle();
    const gaps = await h.repos.coverageGaps.listForRange({ from: '2027-01-09T19:00:00Z', to: '2027-01-09T21:00:00Z' }, 'stream');
    expect(gaps).toContainEqual(
      expect.objectContaining({ startedAt: '2027-01-09T19:59:00.000Z', endedAt: '2027-01-09T19:59:30.000Z', reason: 'storing failed at stop: 2 updates lost' }),
    );
  });

  it('the watchdog keeps the activity mark fresh on a quiet feed, so a restart gap is short', async () => {
    await h.alarm('2027-01-09T17:30:00Z');
    expect(h.state.data.get('lastActivityAt')).toBe('2027-01-09T17:30:00.000Z');
  });

  it('the watchdog alarm reconnects a listener whose socket is gone', async () => {
    h.clock.set('2027-01-09T17:10:00Z');
    h.stream.current!.drop('gone', '2027-01-09T17:10:00.000Z');
    await h.settle();
    expect(h.timers.pending()).toHaveLength(1);
    // The back-off timer never fires (lost); a watchdog wake-up within the grace period waits...
    await h.alarm('2027-01-09T17:10:30Z');
    expect(h.stream.openCount).toBe(0);
    // ...and one after it reconnects.
    await h.alarm('2027-01-09T17:12:00Z');
    await h.settle();
    expect(h.stream.openCount).toBe(1);
    expect(await h.repos.coverageGaps.openGap('stream')).toBeNull();
  });

  it('a restarted object records a gap from its last activity and closes it on reconnect', async () => {
    h.stream.current!.emit([
      {
        messageKey: 'rrc00:a:52.129.96.0/24:announce',
        observedAt: '2027-01-09T17:01:00.000Z',
        collector: 'rrc00',
        peerAsn: 3356,
        peerAddress: null,
        prefix: '52.129.96.0/24',
        kind: 'announce',
        asPath: [3356, 16509],
        regionId: null,
      },
    ]);
    h.clock.set('2027-01-09T17:01:30Z');
    await h.alarm();
    await h.settle();
    expect(h.state.data.get('lastActivityAt')).toBe('2027-01-09T17:01:30.000Z');

    // Eviction: a new listener instance with the same storage and no in-memory session.
    const fresh = createStreamListener({ timers: manualTimers() });
    h.clock.set('2027-01-09T17:05:00Z');
    await fresh.alarm!(h.state, h.ctx);
    await fresh.settle(h.state.id);
    const gaps = await h.repos.coverageGaps.listForRange({ from: '2027-01-09T17:00:00Z', to: '2027-01-09T18:00:00Z' }, 'stream');
    expect(gaps).toEqual([expect.objectContaining({ startedAt: '2027-01-09T17:01:30.000Z', endedAt: '2027-01-09T17:05:00.000Z', reason: 'listener restarted' })]);
  });

  it('duplicates are dropped and writes are capped at the batch size', async () => {
    const many: BgpUpdateInput[] = Array.from({ length: 1200 }, (_, i) => ({
      messageKey: `c:${i}:52.129.96.0/24:announce`,
      observedAt: '2027-01-09T17:01:00.000Z',
      collector: 'c',
      peerAsn: 64500,
      peerAddress: null,
      prefix: '52.129.96.0/24',
      kind: 'announce',
      asPath: [64500],
      regionId: null,
    }));
    h.stream.current!.emit(many);
    h.stream.current!.emit(many.slice(0, 10));
    await h.alarm('2027-01-09T17:02:00Z');
    await h.settle();
    // One batch per event; any backlog continues on the next timers.
    while (h.timers.runAll() > 0) await h.settle();
    const msgs = h.bus.ofType('bgp.ingested');
    expect(msgs.map((m) => m.updateIds!.length)).toEqual([500, 500, 200]);
    expect(DEFAULTS.maxBatch).toBeLessThanOrEqual(MAX_UPDATE_BATCH);
  });

  it('rejects a bad arm request and a second campaign', async () => {
    const bad = await h.listener.fetch!(new Request('https://x/arm', { method: 'POST', body: '{}' }), h.state, h.ctx);
    expect(bad.status).toBe(400);
    const other = await h.listener.fetch!(new Request('https://x/arm', { method: 'POST', body: JSON.stringify({ campaignId: 'other' }) }), h.state, h.ctx);
    expect(other.status).toBe(409);
    const status = await (await h.listener.fetch!(new Request('https://x/status'), h.state, h.ctx)).json();
    expect(status).toMatchObject({ campaignId: CAMPAIGN, listening: true, connected: true });
  });
});

describe('stream listener: starts and stops from the seed schedule', () => {
  it('holds a socket exactly during window +/- margin, across all of January (time-shifted)', async () => {
    const h = await harness('2026-12-18T00:00:00Z');
    const res = (await (await h.arm()).json()) as { listening: boolean; nextAlarm: string };
    expect(res.listening).toBe(false);
    expect(h.stream.subscriptions).toHaveLength(0);
    expect(res.nextAlarm).toBe('2027-01-09T16:00:00.000Z');

    const regions: Region[] = await h.repos.regions.listByCampaign(CAMPAIGN);
    const settings = await h.ctx.settings.all();
    const expectedOpen = (t: Date) => [...regionModes(regions, t, settings).values()].includes('window');

    // Follow the alarm chain, as the runtime would, and check the socket at every wake-up.
    const opened: string[] = [];
    const closed: string[] = [];
    let wasOpen = false;
    let wakes = 0;
    while (h.state.alarmAt() && wakes < 20_000) {
      const at = h.state.alarmAt()!;
      await h.alarm(at);
      wakes += 1;
      const open = h.stream.openCount === 1;
      expect(h.stream.openCount).toBeLessThanOrEqual(1);
      expect(open).toBe(expectedOpen(new Date(at)));
      if (open && !wasOpen) opened.push(at);
      if (!open && wasOpen) closed.push(at);
      wasOpen = open;
    }
    expect(h.state.alarmAt()).toBeNull();
    expect(h.stream.openCount).toBe(0);

    // Every first-weekend window start minus 60 min opens the socket; it closes after end + 60 min.
    expect(opened[0]).toBe('2027-01-09T16:00:00.000Z');
    expect(closed[0]).toBe('2027-01-09T23:31:00.000Z');
    expect(opened[1]).toBe('2027-01-10T04:00:00.000Z');
    expect(closed[1]).toBe('2027-01-10T08:01:00.000Z');
    expect(opened.at(-1)).toBe('2027-01-31T06:00:00.000Z');
    expect(closed.at(-1)).toBe('2027-01-31T13:01:00.000Z');
    // The filter: every campaign ASN in path, every published range with more-specifics.
    expect(h.stream.subscriptions[0]!.filter.asnsInPath).toEqual([...new Set(SEED.regions.map((r) => r.asn))].sort((a, b) => a - b));
  });

  it('helpers agree with the schedule', async () => {
    const h = await harness('2026-12-18T00:00:00Z');
    const regions = await h.repos.regions.listByCampaign(CAMPAIGN);
    const s = await h.ctx.settings.all();
    expect(shouldListen(regions, new Date('2027-01-09T15:59:59Z'), s)).toBe(false);
    expect(shouldListen(regions, new Date('2027-01-09T16:00:00Z'), s)).toBe(true);
    expect(nextListenStart(regions, new Date('2027-02-01T00:00:00Z'), s)).toBeNull();
  });
});

describe('stream listener: daily runs before the first window', () => {
  it('connects at each daily run for its length, then only around windows from the first window on', async () => {
    const h = await harness('2027-01-07T00:00:00Z', { dailyRuns: ['04:00', '16:00'] });
    const res = (await (await h.arm()).json()) as { listening: boolean; nextAlarm: string };
    expect(res.listening).toBe(false);
    expect(res.nextAlarm).toBe('2027-01-07T04:00:00.000Z');

    const regions: Region[] = await h.repos.regions.listByCampaign(CAMPAIGN);
    const settings = await h.ctx.settings.all();
    const inWindow = (t: Date) => [...regionModes(regions, t, settings).values()].includes('window');

    const opened: string[] = [];
    const closed: string[] = [];
    let wasOpen = false;
    let wakes = 0;
    while (h.state.alarmAt() && Date.parse(h.state.alarmAt()!) < Date.parse('2027-01-11T00:00:00Z') && wakes < 20_000) {
      const at = h.state.alarmAt()!;
      await h.alarm(at);
      wakes += 1;
      const open = h.stream.openCount === 1;
      expect(open).toBe(inWindow(new Date(at)) || inDailyRun(regions, new Date(at), settings));
      if (open && !wasOpen) opened.push(at);
      if (!open && wasOpen) closed.push(at);
      wasOpen = open;
    }
    // Two one-hour runs a day until the Seoul window; the Jan 9 16:00 run is the window's own start.
    expect(opened.slice(0, 6)).toEqual([
      '2027-01-07T04:00:00.000Z',
      '2027-01-07T16:00:00.000Z',
      '2027-01-08T04:00:00.000Z',
      '2027-01-08T16:00:00.000Z',
      '2027-01-09T04:00:00.000Z',
      '2027-01-09T16:00:00.000Z',
    ]);
    expect(closed.slice(0, 5)).toEqual([
      '2027-01-07T05:00:00.000Z',
      '2027-01-07T17:00:00.000Z',
      '2027-01-08T05:00:00.000Z',
      '2027-01-08T17:00:00.000Z',
      '2027-01-09T05:00:00.000Z',
    ]);
    // After the first window, no daily runs: the next opening is the next window.
    expect(closed[5]).toBe('2027-01-09T23:31:00.000Z');
    expect(opened[6]).toBe('2027-01-10T04:00:00.000Z');
    expect(closed[6]).toBe('2027-01-10T08:01:00.000Z');
    expect(opened.filter((t) => t.endsWith('16:00:00.000Z') && t > '2027-01-09T16:00:00.000Z')).toEqual([]);
  });

  it('helpers: a run crossing midnight, an empty list, and nothing once the first window is reached', async () => {
    const h = await harness('2026-12-30T00:00:00Z', { dailyRuns: ['23:30'] });
    const regions = await h.repos.regions.listByCampaign(CAMPAIGN);
    const s = await h.ctx.settings.all();
    expect(inDailyRun(regions, new Date('2026-12-30T23:29:59Z'), s)).toBe(false);
    expect(inDailyRun(regions, new Date('2026-12-30T23:30:00Z'), s)).toBe(true);
    expect(inDailyRun(regions, new Date('2026-12-31T00:29:59Z'), s)).toBe(true);
    expect(inDailyRun(regions, new Date('2026-12-31T00:30:00Z'), s)).toBe(false);
    expect(nextListenStart(regions, new Date('2026-12-30T12:00:00Z'), s)?.toISOString()).toBe('2026-12-30T23:30:00.000Z');
    expect(inDailyRun(regions, new Date('2027-01-12T23:45:00Z'), s)).toBe(false);
    const off = { ...s, 'bgp.stream.daily_runs_utc': [] };
    expect(inDailyRun(regions, new Date('2026-12-30T23:45:00Z'), off)).toBe(false);
    expect(nextListenStart(regions, new Date('2026-12-30T12:00:00Z'), off)?.toISOString()).toBe('2027-01-09T16:00:00.000Z');
  });

  it('daily runs stay over once the first window is reached, even if that region is disabled later', async () => {
    const h = await harness('2027-01-10T00:00:00Z', { dailyRuns: ['04:00', '16:00'] });
    const regions = await h.repos.regions.listByCampaign(CAMPAIGN);
    const s = await h.ctx.settings.all();
    const withoutFirst = regions.map((r) => (r.id === SEOUL ? { ...r, enabled: false } : r));
    expect(inDailyRun(withoutFirst, new Date('2027-01-10T16:30:00Z'), s)).toBe(false);
  });

  it('the shipped default is two one-hour runs at 04:00 and 16:00 UTC', async () => {
    const { parseSetting } = await import('@routemon/contracts');
    expect(parseSetting('bgp.stream.daily_runs_utc', undefined)).toEqual(['04:00', '16:00']);
    expect(parseSetting('bgp.stream.daily_run_minutes', undefined)).toBe(60);
    expect(() => parseSetting('bgp.stream.daily_runs_utc', ['4pm'])).toThrow();
  });
});
