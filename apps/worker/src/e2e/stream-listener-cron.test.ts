import { readFileSync } from 'node:fs';
import { regionModes, type Providers, type Region } from '@routemon/contracts';
import { FakeRawStore, NO_PROVIDERS, TEST_CONFIG, captureLogger, createTestDb, fixedClock } from '@routemon/contracts/testing';
import { createRepositories, loadSeed } from '@routemon/storage';
import { describe, expect, it } from 'vitest';
import { MODULES } from '../index';
import { FakeStream, deployment } from './harness';

/**
 * Cron -> stream listener wiring: runtime.runCron(MODULES) with ctx.durables.streamListener
 * backed by a Durable Object namespace whose objects run the handler index.ts's
 * BgpStreamListener class delegates to (durableHandler(MODULES, 'streamListener')). Campaign
 * one from seed/campaign-1.json; every expectation is computed from the seeded rows.
 */

const SEED = JSON.parse(readFileSync(new URL('../../../../seed/campaign-1.json', import.meta.url), 'utf8')) as { campaign: { id: string; published_ranges: { prefix: string }[] } };
const SEED_AT = '2026-12-22T00:00:00Z';
const HOUR = 3_600_000;
const MINUTE = 60_000;

let scopes = 0;

async function setup() {
  const db = createTestDb();
  const repos = createRepositories(db);
  await loadSeed(repos, SEED, { now: SEED_AT });
  // These tests check window listening; daily pre-window runs are covered in listener.test.ts.
  await repos.settings.set('bgp.stream.daily_runs_utc', [], 'test', SEED_AT);
  const clock = fixedClock(SEED_AT);
  const log = captureLogger();
  const stream = new FakeStream();
  const providers: Providers = { ...NO_PROVIDERS, bgpStream: stream };
  const dep = deployment({ modules: MODULES, db, providers, raw: new FakeRawStore(), clock, log, config: TEST_CONFIG, scope: `cron-${++scopes}` });
  const regions: Region[] = await repos.regions.listByCampaign(SEED.campaign.id);
  const settings = await dep.newContext().settings.all();
  const inWindow = (at: Date) => [...regionModes(regions, at, settings).values()].includes('window');
  const margin = settings['cadence.window.margin_minutes'] * MINUTE;
  // The first window of the campaign, and a whole hour inside it.
  const first = [...regions].sort((a, b) => Date.parse(a.windowStart) - Date.parse(b.windowStart))[0]!;
  const insideHour = new Date(Math.ceil(Date.parse(first.windowStart) / HOUR) * HOUR);
  // A whole hour well before any window.
  const beforeHour = new Date(Math.floor((Date.parse(first.windowStart) - margin - 24 * HOUR) / HOUR) * HOUR);
  const tick = async (at: Date) => {
    clock.set(at);
    await dep.cron(at);
  };
  const status = async () => {
    const res = await dep.namespace.client().fetch(SEED.campaign.id, new Request('https://stream-listener/status'));
    return (await res.json()) as { campaignId: string | null; listening: boolean; connected: boolean; nextAlarm: string | null };
  };
  return { dep, stream, log, clock, regions, first, margin, insideHour, beforeHour, inWindow, tick, status };
}

describe('cron arms the stream listener through the Durable Object slot', () => {
  it('inside a window, the :00 cron arms the campaign listener and a subscription opens with the campaign filter', async () => {
    const t = await setup();
    expect(t.insideHour.getUTCMinutes()).toBe(0);
    expect(t.inWindow(t.insideHour)).toBe(true);

    await t.tick(t.insideHour);

    expect(t.dep.namespace.requests).toEqual([{ name: SEED.campaign.id, method: 'POST', path: '/arm', body: { campaignId: SEED.campaign.id } }]);
    expect(t.stream.subscriptions).toHaveLength(1);
    const filter = t.stream.subscriptions[0]!.filter;
    expect(filter.asnsInPath).toEqual([...new Set(t.regions.filter((r) => r.enabled).map((r) => r.asn))].sort((a, b) => a - b));
    expect(filter.prefixes).toEqual([...new Set(SEED.campaign.published_ranges.map((r) => r.prefix))].sort());
    expect(t.log.entries.some((e) => e.message === 'bgp: stream connected')).toBe(true);

    const s = await t.status();
    expect(s).toMatchObject({ campaignId: SEED.campaign.id, listening: true, connected: true });
    // The watchdog alarm is set a minute ahead while listening.
    expect(Date.parse(s.nextAlarm!)).toBe(t.insideHour.getTime() + MINUTE);
  });

  it('re-arming on the next hour keeps the one subscription', async () => {
    const t = await setup();
    await t.tick(t.insideHour);
    const next = new Date(t.insideHour.getTime() + HOUR);
    expect(t.inWindow(next)).toBe(true);
    await t.tick(next);
    expect(t.dep.namespace.requests).toHaveLength(2);
    expect(t.stream.subscriptions).toHaveLength(1);
    expect(t.stream.open).not.toBeNull();
  });

  it('a cron off the hour does not reach the listener', async () => {
    const t = await setup();
    await t.tick(new Date(t.insideHour.getTime() + 7 * MINUTE));
    expect(t.dep.namespace.requests).toEqual([]);
    expect(t.stream.subscriptions).toEqual([]);
  });

  it('outside every window, the arm request reaches the listener but no subscription opens; the alarm opens it at listen start', async () => {
    const t = await setup();
    expect(t.inWindow(t.beforeHour)).toBe(false);

    await t.tick(t.beforeHour);

    expect(t.dep.namespace.requests).toHaveLength(1);
    expect(t.stream.subscriptions).toEqual([]);
    const s = await t.status();
    expect(s).toMatchObject({ campaignId: SEED.campaign.id, listening: false, connected: false });
    const listenStart = Date.parse(t.first.windowStart) - t.margin;
    expect(Date.parse(s.nextAlarm!)).toBe(listenStart);

    // The Durable Object alarm, not the cron, starts listening on time.
    t.clock.set(new Date(listenStart));
    expect(await t.dep.namespace.fireAlarms(listenStart)).toBe(1);
    expect(t.stream.subscriptions).toHaveLength(1);
    expect((await t.status()).connected).toBe(true);
  });

  it('after the last window plus margin, the cron stops the listener and closes the subscription', async () => {
    const t = await setup();
    await t.tick(t.insideHour);
    expect(t.stream.open).not.toBeNull();
    const lastEnd = Math.max(...t.regions.map((r) => Date.parse(r.windowEnd)));
    const after = new Date(Math.ceil((lastEnd + t.margin + MINUTE) / HOUR) * HOUR);
    expect(t.inWindow(after)).toBe(false);
    await t.tick(after);
    expect(t.stream.open).toBeNull();
    expect(t.stream.subscriptions[0]!.closed).toBe(true);
    expect(t.log.entries.some((e) => e.message === 'bgp: stream listener stopped')).toBe(true);
    expect(await t.status()).toMatchObject({ listening: false, connected: false, nextAlarm: null });
  });
});
