import { ProbeInfo, ProbeLimits, ProbeResult, RateLimitedError, type CreateMeasurementRequest } from '@routemon/contracts';
import { PROBE_FIXTURES, listFixtures, loadFixture, type ProviderFixture } from '@routemon/contracts/fixtures';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PACKETS,
  GlobalpingProvider,
  MAX_PACKETS,
  ProviderHttpError,
  ProviderTimeoutError,
  USER_AGENT,
  create,
  measurementBody,
  mapProbeResult,
  type FetchLike,
} from './index';

/** A fetch that answers every call with one canned response and records the requests. */
function cannedFetch(status: number, body: unknown, headers: Record<string, string> = {}) {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const fn: FetchLike = async (url, init) => {
    calls.push({ url, init });
    return new Response(body === null ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
  };
  return { fn, calls };
}

function providerFor(f: ProviderFixture, status = 200, body: unknown = f.response, headers: Record<string, string> = {}) {
  const canned = cannedFetch(status, body, headers);
  const now = typeof f.context.now === 'string' ? new Date(f.context.now) : new Date('2027-01-09T17:00:00Z');
  return { provider: new GlobalpingProvider({ token: 'test-token', fetch: canned.fn, now: () => now }), calls: canned.calls };
}

const REQUEST: CreateMeasurementRequest = {
  host: 'target.example.net',
  spec: { type: 'mtr', protocol: 'TCP', port: 3478 },
  probes: [
    { sourceId: 'src-a', city: 'Alpha City', asn: 64500 },
    { sourceId: 'src-b', city: 'Beta Town', country: 'ZZ' },
  ],
};

type Case = (f: ProviderFixture) => Promise<void>;

const fetchCase: Case = async (f) => {
  const { provider, calls } = providerFor(f);
  const got = await provider.fetchResult((f.response as { id: string }).id);
  const expected = f.expected as { status: string; results?: unknown[] };
  expect(got.status).toBe(expected.status);
  if (got.status === 'finished') {
    expect(got.results).toEqual(expected.results);
    expect(got.raw).toEqual(f.response);
    for (const r of got.results) ProbeResult.parse(r);
    // A result that is not ok never carries loss.
    for (const r of got.results.filter((x) => x.status !== 'ok')) {
      expect([r.lossPct, r.reached, r.rttAvgMs, r.rttWorstMs]).toEqual([null, null, null, null]);
    }
  }
  expect(calls[0]!.url).toBe(`https://api.globalping.io/v1/measurements/${(f.response as { id: string }).id}`);
  expect(new Headers(calls[0]!.init?.headers).get('authorization')).toBe('Bearer test-token');
  expect(new Headers(calls[0]!.init?.headers).get('user-agent')).toBe(USER_AGENT);
  expect(calls[0]!.init?.signal).toBeInstanceOf(AbortSignal);
};

const CASES: Record<string, Case> = {
  'create-measurement.json': async (f) => {
    const res = f.response as { status: number; headers: Record<string, string>; body: unknown };
    const { provider, calls } = providerFor(f, res.status, res.body, res.headers);
    const got = await provider.createMeasurement(REQUEST);
    expect({ providerRef: got.providerRef }).toEqual(f.expected);
    expect(got.raw).toEqual(res.body);
    expect(calls[0]!.init?.method).toBe('POST');
    expect(JSON.parse(String(calls[0]!.init?.body))).toEqual(measurementBody(REQUEST));
  },
  'limits.json': async (f) => {
    const { provider } = providerFor(f);
    const got = await provider.getLimits();
    expect(got).toEqual(f.expected);
    ProbeLimits.parse(got);
  },
  'measurement-in-progress.json': fetchCase,
  'mtr-probe-offline.json': fetchCase,
  'mtr-tcp-blank-aws-hops.json': fetchCase,
  'mtr-tcp-clean.json': fetchCase,
  'mtr-tcp-lossy.json': fetchCase,
  'mtr-tcp-unreachable.json': fetchCase,
  'mtr-unresolved-target.json': fetchCase,
  'probes-list.json': async (f) => {
    const { provider } = providerFor(f);
    const probes = await provider.listProbes();
    expect(probes).toHaveLength((f.response as unknown[]).length);
    for (const p of probes) ProbeInfo.parse(p);
    const excludedAsns = f.context.excludedSourceAsns as number[];
    const { eligible, excludedTagPrefixes } = f.expected as { eligible: ProbeInfo[]; excludedTagPrefixes: string[] };
    const kept = probes.filter(
      (p) => !(p.asn !== null && excludedAsns.includes(p.asn)) && !p.tags.some((t) => excludedTagPrefixes.some((x) => t.startsWith(x))),
    );
    expect(kept).toEqual(eligible);
  },
  'rate-limited.json': async (f) => {
    const res = f.response as { status: number; headers: Record<string, string>; body: unknown };
    const { provider } = providerFor(f, res.status, res.body, res.headers);
    const err = await provider.createMeasurement(REQUEST).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RateLimitedError);
    const { retryAfterSeconds } = f.expected as { retryAfterSeconds: number };
    expect((err as RateLimitedError).retryAt).toBe(new Date(Date.parse(f.context.now as string) + retryAfterSeconds * 1000).toISOString().replace('.000Z', 'Z'));
  },
};

describe('probe provider against every fixture', () => {
  const files = listFixtures(PROBE_FIXTURES);

  it('has a case for every fixture file', () => {
    expect(files.length).toBeGreaterThan(0);
    expect(files.map((p) => p.split('/').pop()).sort()).toEqual(Object.keys(CASES).sort());
  });

  for (const path of files) {
    const name = path.split('/').pop()!;
    it(name, async () => {
      await CASES[name]!(loadFixture(path));
    });
  }
});

describe('request building', () => {
  it('sends one location with limit 1 per selector, with the asn and country when given', () => {
    expect(measurementBody(REQUEST)).toEqual({
      type: 'mtr',
      target: 'target.example.net',
      inProgressUpdates: false,
      locations: [
        { city: 'Alpha City', asn: 64500, limit: 1 },
        { city: 'Beta Town', country: 'ZZ', limit: 1 },
      ],
      measurementOptions: { protocol: 'TCP', packets: 16, port: 3478 },
    });
  });

  it('omits the port for ICMP and supports TCP ping', () => {
    expect(measurementBody({ ...REQUEST, spec: { type: 'mtr', protocol: 'ICMP', port: 3478 } }).measurementOptions).toEqual({ protocol: 'ICMP', packets: 16 });
    expect(measurementBody({ ...REQUEST, spec: { type: 'ping', protocol: 'ICMP', port: null } }).measurementOptions).toEqual({ packets: 16 });
    expect(measurementBody({ ...REQUEST, spec: { type: 'ping', protocol: 'TCP', port: 5061 } }).measurementOptions).toEqual({ packets: 16, protocol: 'TCP', port: 5061 });
  });

  it('sends the documented maximum of 16 packets by default, for MTR and ping', () => {
    expect(DEFAULT_PACKETS).toBe(16);
    expect(MAX_PACKETS).toBe(16);
  });

  it('the packets option reaches the POST body and is kept within the documented range of 1 to 16', async () => {
    const sent = async (packets: number | undefined, type: 'mtr' | 'ping' = 'mtr') => {
      const { fn, calls } = cannedFetch(202, { id: 'm1' });
      const p = new GlobalpingProvider({ token: 't', fetch: fn, ...(packets !== undefined ? { packets } : {}) });
      await p.createMeasurement({ ...REQUEST, spec: { type, protocol: 'ICMP', port: null } });
      return (JSON.parse(String(calls[0]!.init!.body)) as { measurementOptions: { packets: number } }).measurementOptions.packets;
    };
    expect(await sent(undefined)).toBe(16);
    expect(await sent(undefined, 'ping')).toBe(16);
    expect(await sent(8)).toBe(8);
    expect(await sent(8, 'ping')).toBe(8);
    expect(await sent(40)).toBe(16);
    expect(await sent(0)).toBe(1);
    expect(await sent(Number.NaN)).toBe(16);
  });

  it('the packet count leaves the cost unchanged: still one location with limit 1 per slot', () => {
    // The provider charges one test per probe (the sum of location limits), whatever the
    // packet count, so raising packets leaves the hourly budget unchanged.
    for (const packets of [1, 3, 16]) {
      const body = measurementBody(REQUEST, packets) as { locations: { limit: number }[] };
      expect(body.locations.reduce((n, l) => n + l.limit, 0)).toBe(REQUEST.probes.length);
    }
  });

  it('refuses to create a measurement with no probes', async () => {
    const { fn, calls } = cannedFetch(202, { id: 'x' });
    const p = new GlobalpingProvider({ token: 't', fetch: fn });
    await expect(p.createMeasurement({ ...REQUEST, probes: [] })).rejects.toThrow(/no probes/);
    expect(calls).toHaveLength(0);
  });
});

describe('timeouts', () => {
  /** A fetch that never answers; it rejects only when its signal aborts. */
  const hanging = (honourSignal: boolean): FetchLike => (_url, init) =>
    new Promise<Response>((_, reject) => {
      if (honourSignal) init?.signal?.addEventListener('abort', () => reject(init.signal!.reason));
    });

  for (const honourSignal of [true, false]) {
    it(`every call rejects with a typed retryable error within the timeout (fetch ${honourSignal ? 'honours' : 'ignores'} the signal)`, async () => {
      const p = new GlobalpingProvider({ token: 't', fetch: hanging(honourSignal), timeoutMs: 30 });
      const started = Date.now();
      const calls = [p.getLimits(), p.listProbes(), p.fetchResult('x'), p.createMeasurement(REQUEST)];
      for (const c of calls) {
        const err = await c.catch((e: unknown) => e);
        expect(err).toBeInstanceOf(ProviderTimeoutError);
        expect((err as ProviderTimeoutError).retryable).toBe(true);
      }
      expect(Date.now() - started).toBeLessThan(2_000);
    });
  }

  it('aborts the underlying request', async () => {
    let signal: AbortSignal | undefined;
    const fn: FetchLike = (_url, init) => {
      signal = init?.signal ?? undefined;
      return new Promise<Response>(() => {});
    };
    await new GlobalpingProvider({ token: 't', fetch: fn, timeoutMs: 10 }).getLimits().catch(() => null);
    expect(signal?.aborted).toBe(true);
  });
});

describe('error handling', () => {
  it('an accepted create with no id carries the 2xx status', async () => {
    const { fn } = cannedFetch(202, { probesCount: 1 });
    const err = await new GlobalpingProvider({ token: 't', fetch: fn }).createMeasurement(REQUEST).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderHttpError);
    expect((err as ProviderHttpError).status).toBe(202);
  });

  it('reports a missing measurement as failed rather than throwing', async () => {
    const { fn } = cannedFetch(404, { error: { type: 'not_found', message: 'Couldn\'t find the requested measurement.' } });
    const got = await new GlobalpingProvider({ token: 't', fetch: fn }).fetchResult('gone');
    expect(got.status).toBe('failed');
  });

  it('throws on other HTTP errors', async () => {
    const { fn } = cannedFetch(422, { error: { type: 'no_probes_found', message: 'No suitable probes supplied.' } });
    await expect(new GlobalpingProvider({ token: 't', fetch: fn }).createMeasurement(REQUEST)).rejects.toThrow(/422.*No suitable probes/);
  });

  it('rate limit without a retry header has a null retryAt', async () => {
    const { fn } = cannedFetch(429, null);
    const err = await new GlobalpingProvider({ token: 't', fetch: fn }).getLimits().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RateLimitedError);
    expect((err as RateLimitedError).retryAt).toBeNull();
  });
});

describe('result mapping beyond the fixtures', () => {
  const probe = { city: 'Alpha City', country: 'ZZ', asn: 64500, network: 'Example Net' };

  it('maps a ping result', () => {
    const r = mapProbeResult('ping', probe, {
      status: 'finished',
      resolvedAddress: '192.0.2.10',
      stats: { min: 1, avg: 2, max: 3, total: 3, rcv: 3, drop: 0, loss: 0 },
    });
    expect(r).toMatchObject({ status: 'ok', reached: true, lossPct: 0, rttAvgMs: 2, rttWorstMs: 3, hops: [] });
    const lost = mapProbeResult('ping', probe, { status: 'finished', resolvedAddress: '192.0.2.10', stats: { total: 3, rcv: 0, loss: 100 } });
    expect(lost).toMatchObject({ status: 'ok', reached: false, lossPct: 100, rttAvgMs: null });
  });

  it('a failed probe that resolved the target is failed, not unresolved, and never loss', () => {
    const r = mapProbeResult('mtr', probe, { status: 'failed', rawOutput: 'internal error', resolvedAddress: '192.0.2.10', hops: [] });
    expect(r).toMatchObject({ status: 'failed', lossPct: null, reached: null });
  });

  it('a last hop that answers from another address is not reached', () => {
    const r = mapProbeResult('mtr', probe, {
      status: 'finished',
      resolvedAddress: '192.0.2.10',
      hops: [{ resolvedAddress: '198.51.100.1', resolvedHostname: '198.51.100.1', asn: [64501], stats: { min: 1, avg: 1, max: 1, total: 3, rcv: 3, loss: 0 } }],
    });
    expect(r).toMatchObject({ reached: false, lossPct: 100, rttAvgMs: null });
  });
});

describe('create(env)', () => {
  it('is null without the token secret and a provider with it', () => {
    expect(create({})).toBeNull();
    expect(create({ GLOBALPING_TOKEN: '  ' })).toBeNull();
    const p = create({ GLOBALPING_TOKEN: 'abc' });
    expect(p).not.toBeNull();
    expect(p!.key).toBe('globalping');
  });
});
