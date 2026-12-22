import { LookupFailedError, isGlobalAddress, type LookupBudget } from '@routemon/contracts';
import { BGP_POLL_FIXTURES, loadFixture } from '@routemon/contracts/fixtures';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  RadarProvider,
  TtlCache,
  createRadarLookups,
  isolateLookupState,
  longestMatch,
  newLookupState,
  resetLookupState,
  type FetchLike,
  type LookupState,
} from './index';

const lpm = loadFixture(`${BGP_POLL_FIXTURES}/origin-longest-match.json`);
const entity = loadFixture(`${BGP_POLL_FIXTURES}/asn-entity.json`);
const ADDRESS = (lpm.context as { address: string }).address;
const ORIGIN = (lpm.expected as { origin: number }).origin;
const ENTITY_ASN = (entity.context as { asn: number }).asn;
const NAME = (entity.expected as { name: string }).name;
const AT = '2027-01-09T17:00:00Z';
const T0 = Date.parse('2027-01-09T17:00:00Z');
const PFX2AS = '/radar/bgp/routes/pfx2as';
const ENTITY = `/radar/entities/asns/${ENTITY_ASN}`;

type Reply = { status: number; body: unknown; headers?: Record<string, string> } | 'hang' | 'throw';

/** Fetch stub routed by path suffix. A route's reply may be changed between calls. */
function stub(routes: Record<string, Reply>) {
  const calls: string[] = [];
  const fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    calls.push(`${u.pathname}?${u.searchParams.toString()}`);
    const hit = Object.entries(routes).find(([path]) => u.pathname.endsWith(path));
    const r: Reply = hit?.[1] ?? { status: 404, body: { success: false, errors: [{ message: 'not found' }] } };
    if (r === 'throw') throw new TypeError('network down');
    if (r === 'hang') {
      return new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal!.reason)));
    }
    // Answer on a later tick, so concurrent lookups overlap.
    await new Promise((resolve) => setTimeout(resolve, 0));
    return new Response(typeof r.body === 'string' ? r.body : JSON.stringify(r.body), { status: r.status, headers: r.headers ?? {} });
  };
  return { fetch, calls, routes };
}

/** Builds lookups on a private state and a controllable clock. */
function setup(routes: Record<string, Reply>, opts: { originTtlMs?: number; nameTtlMs?: number; timeoutMs?: number; state?: LookupState } = {}) {
  const clock = { t: T0 };
  const s = stub(routes);
  const state = opts.state ?? newLookupState();
  const client = new RadarProvider({ token: 't', fetch: s.fetch, now: () => new Date(clock.t), timeoutMs: opts.timeoutMs ?? 1000 });
  const l = createRadarLookups(client, { now: () => clock.t, originTtlMs: opts.originTtlMs, nameTtlMs: opts.nameTtlMs }, state);
  return { l, clock, state, ...s };
}

const ok = (body: unknown): Reply => ({ status: 200, body });
const emptyPfx2as = ok({ success: true, errors: [], result: { meta: {}, prefix_origins: [] } });

async function failure(p: Promise<unknown>): Promise<LookupFailedError> {
  const e = await p.then(
    () => null,
    (err: unknown) => err,
  );
  expect(e).toBeInstanceOf(LookupFailedError);
  return e as LookupFailedError;
}

beforeEach(() => resetLookupState());

describe('fixtures', () => {
  it('origin: the most specific covering prefix, then most peers', async () => {
    const { l, calls } = setup({ [PFX2AS]: ok(lpm.response) });
    expect(await l.originAt(ADDRESS, AT)).toBe(ORIGIN);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('prefix=198.51.100.77%2F32');
    expect(calls[0]).toContain('longestPrefixMatch=true');
    expect(longestMatch((lpm.response as { result: { prefix_origins: unknown } }).result.prefix_origins, ADDRESS)).toEqual(lpm.expected);
  });

  it('origin: an IPv6 address is asked as a /128', async () => {
    const { l, calls } = setup({ [PFX2AS]: ok({ success: true, result: { prefix_origins: [{ prefix: '2001:db8::/32', origin: 64500, peer_count: 5 }] } }) });
    expect(await l.originAt('2001:db8::1', AT)).toBe(64500);
    expect(calls[0]).toContain('prefix=2001%3Adb8%3A%3A1%2F128');
  });

  it('origin: no covering route is null, and that null is cached', async () => {
    const { l, calls } = setup({ [PFX2AS]: emptyPfx2as });
    expect(await l.originAt('203.0.113.9', AT)).toBeNull();
    expect(await l.originAt('203.0.113.9', AT)).toBeNull();
    expect(calls).toHaveLength(1);
  });

  it('name: the entity fixture maps to its name', async () => {
    const { l, calls } = setup({ [ENTITY]: ok(entity.response) });
    expect(await l.name(ENTITY_ASN)).toBe(NAME);
    expect(calls).toHaveLength(1);
  });

  it('name: falls back to orgName; neither is null; 404 is null', async () => {
    const r = entity.response as { result: { asn: Record<string, unknown> } };
    const orgOnly = { ...r, result: { asn: { ...r.result.asn, name: '' } } };
    const none = { ...r, result: { asn: { ...r.result.asn, name: ' ', orgName: '' } } };
    expect(await setup({ [ENTITY]: ok(orgOnly) }).l.name(ENTITY_ASN)).toBe('Example Networks');
    expect(await setup({ [ENTITY]: ok(none) }).l.name(ENTITY_ASN)).toBeNull();
    expect(await setup({ [ENTITY]: { status: 404, body: { success: false, errors: [{ message: 'not found' }] } } }).l.name(ENTITY_ASN)).toBeNull();
  });
});

describe('failures throw and are never cached as null', () => {
  const cases: [string, Reply][] = [
    ['HTTP 500', { status: 500, body: { success: false, errors: [{ message: 'boom' }] } }],
    ['HTTP 503 with text body', { status: 503, body: 'unavailable' }],
    ['success:false envelope', ok({ success: false, errors: [{ message: 'nope' }] })],
    ['body without prefix_origins', ok({ success: true, result: {} })],
    ['body that is not JSON', ok('<html>')],
    ['network error', 'throw'],
  ];
  for (const [label, reply] of cases) {
    it(`origin: ${label}`, async () => {
      const s = setup({ [PFX2AS]: reply });
      const e = await failure(s.l.originAt(ADDRESS, AT));
      expect(e.retryAt).toBeNull();
      // Same address after recovery: a fresh call with the real answer, not a cached null.
      s.routes[PFX2AS] = ok(lpm.response);
      expect(await s.l.originAt(ADDRESS, AT)).toBe(ORIGIN);
      expect(s.calls).toHaveLength(2);
    });
  }

  it('origin: timeout', async () => {
    const s = setup({ [PFX2AS]: 'hang' }, { timeoutMs: 5 });
    await failure(s.l.originAt(ADDRESS, AT));
    s.routes[PFX2AS] = ok(lpm.response);
    expect(await s.l.originAt(ADDRESS, AT)).toBe(ORIGIN);
  });

  it('name: 5xx and a body without an asn record', async () => {
    const s = setup({ [ENTITY]: { status: 502, body: {} } });
    await failure(s.l.name(ENTITY_ASN));
    s.routes[ENTITY] = ok({ success: true, result: {} });
    await failure(s.l.name(ENTITY_ASN));
    s.routes[ENTITY] = ok(entity.response);
    expect(await s.l.name(ENTITY_ASN)).toBe(NAME);
    expect(s.calls).toHaveLength(3);
  });
});

describe('rate-limit breaker', () => {
  it('a 429 opens an isolate-wide breaker until retryAt; no calls while open', async () => {
    const s = setup({ [PFX2AS]: { status: 429, body: { success: false, errors: [] }, headers: { 'retry-after': '120' } }, [ENTITY]: ok(entity.response) });
    const retryAt = new Date(T0 + 120_000).toISOString();
    const first = await failure(s.l.originAt(ADDRESS, AT));
    expect(first.retryAt).toBe(retryAt);
    expect(s.calls).toHaveLength(1);

    // Other addresses and name lookups also stop, without calling and without spending budget.
    const budget: LookupBudget = { remaining: 5 };
    expect((await failure(s.l.originAt('192.0.2.1', AT, { budget }))).retryAt).toBe(retryAt);
    expect((await failure(s.l.name(ENTITY_ASN, { budget }))).retryAt).toBe(retryAt);
    expect(budget.remaining).toBe(5);
    expect(s.calls).toHaveLength(1);

    // Another lookups object on the same state sees the breaker too.
    const other = createRadarLookups(new RadarProvider({ token: 't', fetch: async () => new Response('{}') }), { now: () => s.clock.t }, s.state);
    await failure(other.name(1));

    s.clock.t = T0 + 119_999;
    await failure(s.l.originAt(ADDRESS, AT));
    expect(s.calls).toHaveLength(1);

    s.routes[PFX2AS] = ok(lpm.response);
    s.clock.t = T0 + 120_000;
    expect(await s.l.originAt(ADDRESS, AT)).toBe(ORIGIN);
    expect(s.calls).toHaveLength(2);
  });

  it('a cached answer is still served while the breaker is open', async () => {
    const s = setup({ [PFX2AS]: ok(lpm.response) });
    expect(await s.l.originAt(ADDRESS, AT)).toBe(ORIGIN);
    s.routes[PFX2AS] = { status: 429, body: {} };
    await failure(s.l.originAt('192.0.2.1', AT));
    expect(await s.l.originAt(ADDRESS, AT)).toBe(ORIGIN);
  });

  it('the default state is module-scoped, shared across lookups objects', () => {
    expect(isolateLookupState()).toBe(isolateLookupState());
    resetLookupState();
    const a = isolateLookupState();
    expect(isolateLookupState()).toBe(a);
  });
});

describe('budget', () => {
  it('each network call takes one unit; at 0 it throws without calling; cache hits are free', async () => {
    const s = setup({ [PFX2AS]: ok(lpm.response), [ENTITY]: ok(entity.response) });
    const budget: LookupBudget = { remaining: 2 };
    expect(await s.l.originAt(ADDRESS, AT, { budget })).toBe(ORIGIN);
    expect(await s.l.name(ENTITY_ASN, { budget })).toBe(NAME);
    expect(budget.remaining).toBe(0);
    expect(await s.l.originAt(ADDRESS, AT, { budget })).toBe(ORIGIN);
    expect(await s.l.name(ENTITY_ASN, { budget })).toBe(NAME);
    const e = await failure(s.l.originAt('192.0.2.1', AT, { budget }));
    expect(e.retryAt).toBeNull();
    expect(budget.remaining).toBe(0);
    expect(s.calls).toHaveLength(2);
  });

  it('a failed call still spends its unit', async () => {
    const s = setup({ [PFX2AS]: { status: 500, body: {} } });
    const budget: LookupBudget = { remaining: 1 };
    await failure(s.l.originAt(ADDRESS, AT, { budget }));
    expect(budget.remaining).toBe(0);
  });

  it('skipped non-global addresses cost nothing', async () => {
    const s = setup({});
    const budget: LookupBudget = { remaining: 0 };
    expect(await s.l.originAt('10.1.2.3', AT, { budget })).toBeNull();
    expect(s.calls).toHaveLength(0);
  });
});

describe('cache', () => {
  it('origins are cached by address until the TTL', async () => {
    const s = setup({ [PFX2AS]: ok(lpm.response) }, { originTtlMs: 1000 });
    await s.l.originAt(ADDRESS, AT);
    s.clock.t = T0 + 999;
    await s.l.originAt(ADDRESS, AT);
    expect(s.calls).toHaveLength(1);
    s.clock.t = T0 + 1000;
    await s.l.originAt(ADDRESS, AT);
    expect(s.calls).toHaveLength(2);
  });

  it('default TTLs are 6 h for origins and 24 h for names', async () => {
    const s = setup({ [PFX2AS]: ok(lpm.response), [ENTITY]: ok(entity.response) });
    await s.l.originAt(ADDRESS, AT);
    await s.l.name(ENTITY_ASN);
    s.clock.t = T0 + 6 * 3600_000 - 1;
    await s.l.originAt(ADDRESS, AT);
    expect(s.calls).toHaveLength(2);
    s.clock.t = T0 + 6 * 3600_000;
    await s.l.originAt(ADDRESS, AT);
    expect(s.calls).toHaveLength(3);
    s.clock.t = T0 + 24 * 3600_000 - 1;
    await s.l.name(ENTITY_ASN);
    expect(s.calls).toHaveLength(3);
    s.clock.t = T0 + 24 * 3600_000;
    await s.l.name(ENTITY_ASN);
    expect(s.calls).toHaveLength(4);
  });

  it('maxAgeMs refetches a cached origin older than the caller accepts', async () => {
    const s = setup({ [PFX2AS]: ok(lpm.response) });
    await s.l.originAt(ADDRESS, AT);
    s.clock.t = T0 + 5 * 60_000;
    await s.l.originAt(ADDRESS, AT, { maxAgeMs: 5 * 60_000 });
    expect(s.calls).toHaveLength(1);
    s.clock.t = T0 + 5 * 60_000 + 1;
    await s.l.originAt(ADDRESS, AT, { maxAgeMs: 5 * 60_000 });
    expect(s.calls).toHaveLength(2);
    // The refetch reset the entry's age.
    await s.l.originAt(ADDRESS, AT, { maxAgeMs: 1 });
    expect(s.calls).toHaveLength(2);
  });

  it('keys by address, not covering prefix: a sibling address gets its own lookup', async () => {
    const s = setup({ [PFX2AS]: ok(lpm.response) });
    expect(await s.l.originAt('198.51.100.77', AT)).toBe(64510);
    s.routes[PFX2AS] = ok({ success: true, result: { prefix_origins: [...(lpm.response as { result: { prefix_origins: unknown[] } }).result.prefix_origins, { prefix: '198.51.100.128/25', origin: 64999, peer_count: 4 }] } });
    expect(await s.l.originAt('198.51.100.200', AT)).toBe(64999);
    expect(s.calls).toHaveLength(2);
  });

  it('IPv6 spellings of one address share an entry', async () => {
    const s = setup({ [PFX2AS]: ok({ success: true, result: { prefix_origins: [{ prefix: '2001:db8::/32', origin: 64500, peer_count: 5 }] } }) });
    await s.l.originAt('2001:db8::1', AT);
    await s.l.originAt('2001:0DB8:0:0::0001', AT);
    expect(s.calls).toHaveLength(1);
  });

  it('is bounded: the oldest write is evicted first', () => {
    const c = new TtlCache<string, number>(2);
    c.set('a', 1, 1000, 0);
    c.set('b', 2, 1000, 0);
    c.set('c', 3, 1000, 0);
    expect(c.size).toBe(2);
    expect(c.get('a', 1)).toBeUndefined();
    expect(c.get('b', 1)?.value).toBe(2);
    expect(c.get('c', 1)?.value).toBe(3);
  });

  it('the shared state is bounded by its configured size', async () => {
    const state = newLookupState(3, 3);
    const s = setup({ [PFX2AS]: emptyPfx2as }, { state });
    for (let i = 1; i <= 5; i++) await s.l.originAt(`192.0.2.${i}`, AT);
    expect(state.origins.size).toBe(3);
  });
});

describe('in-flight de-duplication', () => {
  it('concurrent lookups for one address or ASN share one call and one budget unit', async () => {
    const s = setup({ [PFX2AS]: ok(lpm.response), [ENTITY]: ok(entity.response) });
    const budget: LookupBudget = { remaining: 10 };
    const results = await Promise.all([
      s.l.originAt(ADDRESS, AT, { budget }),
      s.l.originAt(ADDRESS, AT, { budget }),
      s.l.originAt(ADDRESS, AT, { budget }),
      s.l.name(ENTITY_ASN, { budget }),
      s.l.name(ENTITY_ASN, { budget }),
    ]);
    expect(results).toEqual([ORIGIN, ORIGIN, ORIGIN, NAME, NAME]);
    expect(s.calls).toHaveLength(2);
    expect(budget.remaining).toBe(8);
    expect(s.state.inflight.size).toBe(0);
  });

  it('a shared failure rejects every waiter and leaves nothing behind', async () => {
    const s = setup({ [PFX2AS]: { status: 500, body: {} } });
    const all = await Promise.allSettled([s.l.originAt(ADDRESS, AT), s.l.originAt(ADDRESS, AT)]);
    expect(all.map((r) => r.status)).toEqual(['rejected', 'rejected']);
    for (const r of all) expect((r as PromiseRejectedResult).reason).toBeInstanceOf(LookupFailedError);
    expect(s.calls).toHaveLength(1);
    expect(s.state.inflight.size).toBe(0);
    expect(s.state.origins.size).toBe(0);
  });
});

describe('non-global addresses', () => {
  const skipped = [
    '10.0.0.1', '172.16.5.4', '172.31.255.255', '192.168.1.1', '100.64.0.1', '100.127.255.254', '127.0.0.1',
    '169.254.1.1', '224.0.0.5', '239.255.255.250', '0.0.0.0', '255.255.255.255',
    '::', '::1', 'fe80::1', 'fc00::1', 'fd12:3456::1', 'ff02::1', '::ffff:10.0.0.1', '::ffff:192.0.2.1', '198.18.0.1', '192.0.0.9',
  ];
  const kept = ['192.0.2.1', '198.51.100.1', '203.0.113.1', '2001:db8::1', '172.32.0.1', '100.128.0.1', '8.8.8.8', '2600::1'];

  it('classifies addresses', () => {
    for (const a of skipped) expect(isGlobalAddress(a), a).toBe(false);
    for (const a of kept) expect(isGlobalAddress(a), a).toBe(true);
    expect(isGlobalAddress('not-an-ip')).toBe(false);
    expect(isGlobalAddress('192.0.2.0/24')).toBe(false);
  });

  it('answers null without a call for skipped and unparseable addresses', async () => {
    const s = setup({ [PFX2AS]: ok(lpm.response) });
    for (const a of [...skipped, 'not-an-ip', '*']) expect(await s.l.originAt(a, AT)).toBeNull();
    expect(s.calls).toHaveLength(0);
  });

  it('documentation ranges are looked up', async () => {
    const s = setup({ [PFX2AS]: emptyPfx2as });
    for (const a of ['192.0.2.1', '198.51.100.1', '203.0.113.1', '2001:db8::1']) await s.l.originAt(a, AT);
    expect(s.calls).toHaveLength(4);
  });
});
