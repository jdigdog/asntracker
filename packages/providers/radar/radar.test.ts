import { BgpStateInput, RateLimitedError } from '@routemon/contracts';
import { BGP_POLL_FIXTURES, loadFixture } from '@routemon/contracts/fixtures';
import { describe, expect, it } from 'vitest';
import { RadarHttpError, RadarProvider, RadarTimeoutError, TOKEN_SECRET, cidrWithin, create, flatPath, originOf, type FetchLike } from './index';

const NOW = new Date('2027-01-09T17:05:30Z');

function stubFetch(status: number, body: unknown, headers: Record<string, string> = {}) {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, init });
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers });
  };
  return { fetch, calls };
}

const provider = (fetch: FetchLike, timeoutMs?: number) =>
  new RadarProvider({ token: 'test-token', fetch, now: () => NOW, ...(timeoutMs ? { timeoutMs } : {}) });

describe('radar routes mapping', () => {
  for (const name of ['routes-amazon-origin', 'routes-campaign-origin', 'routes-both-origins']) {
    it(`maps ${name} to the expected BgpState`, async () => {
      const fx = loadFixture(`${BGP_POLL_FIXTURES}/${name}.json`);
      const ctx = fx.context as { prefix: string; campaignAsns: number[]; regionId: string };
      const { fetch, calls } = stubFetch(200, fx.response);
      const { state, raw } = await provider(fetch).routesForPrefix(ctx.prefix, { campaignAsns: ctx.campaignAsns, regionId: ctx.regionId });
      expect(state).toEqual((fx.expected as { state: unknown }).state);
      expect(BgpStateInput.parse(state)).toEqual(state);
      expect(raw).toEqual(fx.response);
      const url = new URL(calls[0]!.url);
      expect(url.pathname).toBe('/client/v4/radar/bgp/routes/realtime');
      expect(url.searchParams.get('prefix')).toBe(ctx.prefix);
      expect((calls[0]!.init!.headers as Record<string, string>).authorization).toBe('Bearer test-token');
    });
  }

  it('amazon-only: one origin at full share, no campaign ASN', async () => {
    const fx = loadFixture(`${BGP_POLL_FIXTURES}/routes-amazon-origin.json`);
    const { state } = await provider(stubFetch(200, fx.response).fetch).routesForPrefix('52.129.96.0/24', { campaignAsns: [402871], regionId: null });
    expect(state.origins).toEqual([{ asn: 16509, peerShare: 1 }]);
    expect(state.campaignAsnPresent).toBe(false);
    expect(state.regionId).toBeNull();
  });

  it('matches a campaign ASN at any AS_PATH position, not only the origin', async () => {
    const body = {
      success: true,
      result: {
        meta: { data_time: '2027-01-09T17:05:00Z' },
        routes: [
          { collector: 'c1', peer_asn: 64500, prefix: '192.0.2.0/24', as_path: [64500, 402871, 16509] },
          { collector: 'c1', peer_asn: 64501, prefix: '192.0.2.0/24', as_path: [64501, [64502, 64503], 16509] },
        ],
      },
    };
    const { state } = await provider(stubFetch(200, body).fetch).routesForPrefix('192.0.2.0/24', { campaignAsns: [402871], regionId: null });
    expect(state.origins).toEqual([{ asn: 16509, peerShare: 1 }]);
    expect(state.campaignAsnPresent).toBe(true);
    expect(state.campaignAsnsSeen).toEqual([402871]);
    expect(state.distinctPathCount).toBe(2);
  });

  it('a trailing AS_SET: one member is the origin, several members give no origin', async () => {
    expect(originOf([3356, 16509])).toBe(16509);
    expect(originOf([3356, [16509]])).toBe(16509);
    expect(originOf([3356, [16509, 402871]])).toBeNull();
    expect(originOf([])).toBeNull();
    const body = {
      success: true,
      result: {
        meta: { data_time: '2027-01-09T17:05:00Z' },
        routes: [
          { collector: 'c1', peer_asn: 64500, prefix: '192.0.2.0/24', as_path: [64500, 3356, 16509] },
          { collector: 'c1', peer_asn: 64501, prefix: '192.0.2.0/24', as_path: [64501, [402871]] },
          { collector: 'c1', peer_asn: 64502, prefix: '192.0.2.0/24', as_path: [64502, [16509, 402871]] },
          { collector: 'c1', peer_asn: 64503, prefix: '192.0.2.0/24', as_path: [] },
        ],
      },
    };
    const { state } = await provider(stubFetch(200, body).fetch).routesForPrefix('192.0.2.0/24', { campaignAsns: [402871], regionId: null });
    // The ambiguous set and the empty path are left out, so the shares add up to 1.
    expect(state.origins).toEqual([
      { asn: 16509, peerShare: 0.5 },
      { asn: 402871, peerShare: 0.5 },
    ]);
    expect(state.peerCount).toBe(4);
    // A campaign ASN inside an ambiguous set still counts as seen.
    expect(state.campaignAsnsSeen).toEqual([402871]);
  });

  it('an unannounced prefix maps to no origins and zero peers', async () => {
    const { state } = await provider(stubFetch(200, { success: true, result: { meta: {}, routes: [] } }).fetch).routesForPrefix('192.0.2.0/24', {
      campaignAsns: [],
      regionId: null,
    });
    expect(state).toMatchObject({ origins: [], peerCount: 0, collectorCount: 0, distinctPathCount: 0, polledAt: NOW.toISOString() });
  });
});

describe('radar prefixes within a range', () => {
  it('returns announced more-specifics, sorted', async () => {
    const fx = loadFixture(`${BGP_POLL_FIXTURES}/prefixes-within-range.json`);
    const range = (fx.context as { range: string }).range;
    const { fetch, calls } = stubFetch(200, fx.response);
    expect(await provider(fetch).prefixesWithin(range)).toEqual((fx.expected as { prefixes: string[] }).prefixes);
    const url = new URL(calls[0]!.url);
    expect(url.pathname).toBe('/client/v4/radar/bgp/routes/pfx2as');
    expect(url.searchParams.get('longestPrefixMatch')).toBe('false');
  });

  it('drops prefixes outside the range', async () => {
    const body = { success: true, result: { prefix_origins: [{ prefix: '198.51.100.0/24' }, { prefix: '192.0.2.128/25' }, { prefix: '192.0.2.0/24' }] } };
    expect(await provider(stubFetch(200, body).fetch).prefixesWithin('192.0.2.0/24')).toEqual(['192.0.2.0/24', '192.0.2.128/25']);
  });
});

describe('radar prefixes by origin', () => {
  it('asks pfx2as by origin and keeps only that origin', async () => {
    const body = {
      success: true,
      result: { prefix_origins: [{ prefix: '198.51.100.0/24', origin: 64500 }, { prefix: '192.0.2.0/24', origin: 64500 }, { prefix: '203.0.113.0/24', origin: 64496 }, { prefix: 'junk', origin: 64500 }] },
    };
    const { fetch, calls } = stubFetch(200, body);
    expect(await provider(fetch).prefixesOriginatedBy(64500)).toEqual(['192.0.2.0/24', '198.51.100.0/24']);
    const url = new URL(calls[0]!.url);
    expect(url.pathname).toBe('/client/v4/radar/bgp/routes/pfx2as');
    expect(url.searchParams.get('origin')).toBe('64500');
    expect(url.searchParams.get('prefix')).toBeNull();
  });

  it('an empty answer is no prefixes', async () => {
    expect(await provider(stubFetch(200, { success: true, result: { prefix_origins: [] } }).fetch).prefixesOriginatedBy(64500)).toEqual([]);
  });
});

describe('radar errors', () => {
  it('429 raises RateLimitedError with Retry-After applied to now', async () => {
    const err = await provider(stubFetch(429, { success: false, errors: [{ message: 'slow down' }] }, { 'retry-after': '30' }).fetch)
      .routesForPrefix('192.0.2.0/24', { campaignAsns: [], regionId: null })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RateLimitedError);
    expect((err as RateLimitedError).retryAt).toBe('2027-01-09T17:06:00.000Z');
  });

  it('429 without Retry-After still gives a retry time', async () => {
    const err = await provider(stubFetch(429, '').fetch).prefixesWithin('192.0.2.0/24').catch((e: unknown) => e);
    expect((err as RateLimitedError).retryAt).toBe('2027-01-09T17:07:30.000Z');
  });

  it('other HTTP errors and unsuccessful envelopes raise RadarHttpError', async () => {
    await expect(provider(stubFetch(500, 'oops').fetch).prefixesWithin('192.0.2.0/24')).rejects.toBeInstanceOf(RadarHttpError);
    await expect(provider(stubFetch(200, { success: false, errors: [{ message: 'bad' }] }).fetch).prefixesWithin('192.0.2.0/24')).rejects.toThrow(/bad/);
  });

  it('times out a hung request', async () => {
    const hang: FetchLike = () => new Promise(() => {});
    await expect(provider(hang, 20).prefixesWithin('192.0.2.0/24')).rejects.toBeInstanceOf(RadarTimeoutError);
  });
});

describe('radar helpers and factory', () => {
  it('cidrWithin handles v4 and v6', () => {
    expect(cidrWithin('192.0.2.128/25', '192.0.2.0/24')).toBe(true);
    expect(cidrWithin('192.0.2.0/24', '192.0.2.0/25')).toBe(false);
    expect(cidrWithin('2001:db8:1::/48', '2001:db8::/32')).toBe(true);
    expect(cidrWithin('2001:db9::/48', '2001:db8::/32')).toBe(false);
    expect(cidrWithin('192.0.2.0/24', '2001:db8::/32')).toBe(false);
  });

  it('flatPath flattens AS_SETs and drops junk', () => {
    expect(flatPath([1, [2, 3], '4', 'x', null])).toEqual([1, 2, 3, 4]);
  });

  it('create returns null without the token', () => {
    expect(create({})).toBeNull();
    expect(create({ [TOKEN_SECRET]: '  ' })).toBeNull();
    expect(create({ [TOKEN_SECRET]: 'abc' })?.key).toBe('radar');
  });
});
