import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { Asn, BgpStateInput, BgpUpdateInput, Hop, ProbeInfo, ProbeLimits, ProbeResult } from '../src/index';
import { BGP_POLL_FIXTURES, BGP_STREAM_FIXTURES, PROBE_FIXTURES, listFixtures, loadFixture } from '../fixtures/index';

/*
 * Provider fixtures: every file is a valid envelope, marked synthetic, and its `expected`
 * parses with the contract schemas. The raw `response` is checked loosely against the
 * provider's documented shape (the schemas below live only in this test).
 */

const RawGlobalpingHop = z.object({
  resolvedAddress: z.string().nullable(),
  resolvedHostname: z.string().nullable(),
  asn: z.array(z.number()),
  stats: z.object({ min: z.number(), avg: z.number(), max: z.number(), total: z.number(), rcv: z.number(), drop: z.number(), loss: z.number() }),
  timings: z.array(z.object({ rtt: z.number() })),
});
const RawGlobalpingMeasurement = z.object({
  id: z.string(),
  type: z.literal('mtr'),
  status: z.enum(['in-progress', 'finished']),
  target: z.string(),
  measurementOptions: z.object({ protocol: z.string(), port: z.number() }),
  results: z.array(
    z.object({
      probe: z.object({ city: z.string(), country: z.string(), asn: z.number(), network: z.string(), tags: z.array(z.string()) }),
      result: z.object({
        status: z.enum(['in-progress', 'finished', 'failed', 'offline']),
        resolvedAddress: z.string().nullable(),
        hops: z.array(RawGlobalpingHop),
      }),
    }),
  ),
});
const RawRadarRoutes = z.object({
  success: z.literal(true),
  result: z.object({
    meta: z.object({ collectors: z.array(z.object({ collector: z.string() })), prefix_origins: z.array(z.object({ origin: z.number() })) }),
    routes: z.array(z.object({ as_path: z.array(z.number()).min(1), collector: z.string(), peer_asn: z.number(), prefix: z.string(), timestamp: z.string() })),
  }),
});
const RawRisMessage = z.object({
  type: z.literal('ris_message'),
  data: z.object({
    timestamp: z.number(),
    peer: z.string(),
    peer_asn: z.string(),
    id: z.string(),
    host: z.string(),
    type: z.literal('UPDATE'),
    path: z.array(z.number()),
    announcements: z.array(z.object({ next_hop: z.string(), prefixes: z.array(z.string()) })).optional(),
    withdrawals: z.array(z.string()).optional(),
  }),
});

const MeasurementExpected = z.union([
  z.object({ status: z.literal('pending') }),
  z.object({ status: z.literal('finished'), results: z.array(ProbeResult).min(1) }),
]);

const EXPECTED: Record<string, z.ZodType> = {
  'create-measurement.json': z.object({ providerRef: z.string() }),
  'rate-limited.json': z.object({ error: z.literal('RateLimitedError'), retryAfterSeconds: z.number().int().positive() }),
  'limits.json': ProbeLimits,
  'probes-list.json': z.object({ eligible: z.array(ProbeInfo).min(1), excludedTagPrefixes: z.array(z.string()) }),
  'routes-amazon-origin.json': z.object({ state: BgpStateInput }),
  'routes-campaign-origin.json': z.object({ state: BgpStateInput }),
  'routes-both-origins.json': z.object({ state: BgpStateInput }),
  'prefixes-within-range.json': z.object({ prefixes: z.array(z.string()).min(1) }),
  'origin-longest-match.json': z.object({ origin: Asn.nullable(), prefix: z.string().nullable() }),
  'asn-entity.json': z.object({ name: z.string().nullable() }),
  'announce.json': z.object({ updates: z.array(BgpUpdateInput).min(1) }),
  'withdraw.json': z.object({ updates: z.array(BgpUpdateInput).min(1) }),
  'window-stream.json': z.object({ updates: z.array(BgpUpdateInput), gaps: z.array(z.object({ startedAt: z.iso.datetime(), reason: z.string() })) }),
};
const expectedSchema = (file: string) => EXPECTED[file.split('/').pop()!] ?? MeasurementExpected;

describe('provider fixtures', () => {
  const files = [...listFixtures(PROBE_FIXTURES), ...listFixtures(BGP_POLL_FIXTURES), ...listFixtures(BGP_STREAM_FIXTURES)];

  it('covers every required case', () => {
    for (const name of [
      'mtr-tcp-clean', 'mtr-tcp-lossy', 'mtr-tcp-unreachable', 'mtr-tcp-blank-aws-hops',
      'routes-amazon-origin', 'routes-campaign-origin', 'routes-both-origins', 'announce', 'withdraw',
    ]) {
      expect(files.some((f) => f.endsWith(`/${name}.json`)), name).toBe(true);
    }
  });

  it.each(files)('%s is a synthetic envelope whose expected output matches the contracts', (file) => {
    const fx = loadFixture(file);
    expect(fx.synthetic).toBe(true);
    const parsed = expectedSchema(file).safeParse(fx.expected);
    expect(parsed.success, parsed.success ? '' : z.prettifyError(parsed.error)).toBe(true);
  });

  const mtr = listFixtures(PROBE_FIXTURES).filter((f) => /\/(mtr-|measurement-)/.test(f));
  it.each(mtr)('%s follows the documented measurement shape and the hop mapping', (file) => {
    const fx = loadFixture(file);
    const raw = RawGlobalpingMeasurement.parse(fx.response);
    const exp = MeasurementExpected.parse(fx.expected);
    if (exp.status === 'pending') {
      expect(raw.status).toBe('in-progress');
      return;
    }
    raw.results.forEach((r, i) => {
      const out = exp.results[i]!;
      expect(out.hops).toHaveLength(r.result.hops.length);
      r.result.hops.forEach((h, j) => {
        const m: Hop = out.hops[j]!;
        expect(m.ttl).toBe(j + 1);
        expect(m.answered).toBe(h.resolvedAddress !== null);
        expect(m.asn).toBe(h.asn[0] ?? null);
        if (!m.answered) expect(m.lossPct).toBeNull(); // silent hops are never loss
      });
      if (out.status !== 'ok') {
        expect(out.lossPct).toBeNull();
        expect(out.reached).toBeNull();
      } else if (!out.reached) {
        expect(out.lossPct).toBe(100);
      } else {
        expect(out.hops.at(-1)!.address).toBe(r.result.resolvedAddress);
      }
    });
  });

  it('blank cloud hops are an unresolved segment, not loss', () => {
    const exp = MeasurementExpected.parse(loadFixture(`${PROBE_FIXTURES}/mtr-tcp-blank-aws-hops.json`).expected);
    if (exp.status !== 'finished') throw new Error('expected finished');
    const r = exp.results[0]!;
    expect(r.reached).toBe(true);
    expect(r.lossPct).toBe(0);
    expect(r.hops.filter((h) => !h.answered).length).toBeGreaterThan(0);
  });

  it.each(listFixtures(BGP_POLL_FIXTURES).filter((f) => f.includes('/routes-')))('%s state agrees with its routes', (file) => {
    const fx = loadFixture(file);
    const raw = RawRadarRoutes.parse(fx.response);
    const { state } = z.object({ state: BgpStateInput }).parse(fx.expected);
    const origins = new Set(raw.result.routes.map((r) => r.as_path.at(-1)));
    expect(new Set(state.origins.map((o) => o.asn))).toEqual(origins);
    expect(state.origins.reduce((s, o) => s + o.peerShare, 0)).toBeCloseTo(1, 6);
    const campaign = (fx.context.campaignAsns as number[]) ?? [];
    expect(state.campaignAsnPresent).toBe(raw.result.routes.some((r) => r.as_path.some((a) => campaign.includes(a))));
  });

  it.each(['announce.json', 'withdraw.json'])('ris-live/%s follows the documented message shape', (name) => {
    const fx = loadFixture(`${BGP_STREAM_FIXTURES}/${name}`);
    const raw = RawRisMessage.parse(fx.response);
    const { updates } = z.object({ updates: z.array(BgpUpdateInput) }).parse(fx.expected);
    const prefixes = [...(raw.data.announcements ?? []).flatMap((a) => a.prefixes), ...(raw.data.withdrawals ?? [])];
    expect(updates.map((u) => u.prefix).sort()).toEqual(prefixes.sort());
    expect(new Set(updates.map((u) => u.messageKey)).size).toBe(updates.length);
  });
});
