import {
  RateLimitedError,
  type CreateMeasurementRequest,
  type FetchResult,
  type Hop,
  type ProbeInfo,
  type ProbeLimits,
  type ProbeProvider,
  type ProbeResult,
} from '@routemon/contracts';

/**
 * Test double for the probe provider. Used by this module's tests only; it never touches the
 * network. Results are synthetic and use documentation addresses and ASNs.
 */

export const TARGET_ADDRESS = '192.0.2.10';

export function syntheticHops(lastAsn = 64510): Hop[] {
  const hop = (ttl: number, address: string | null, asn: number | null): Hop => ({
    ttl,
    answered: address !== null,
    address,
    hostname: null,
    asn,
    asnName: null,
    sent: 3,
    received: address !== null ? 3 : 0,
    lossPct: address !== null ? 0 : null,
    rttBestMs: address !== null ? ttl : null,
    rttAvgMs: address !== null ? ttl + 0.5 : null,
    rttWorstMs: address !== null ? ttl + 1 : null,
  });
  return [hop(1, '198.51.100.1', 64501), hop(2, null, null), hop(3, '203.0.113.7', 64502), hop(4, TARGET_ADDRESS, lastAsn)];
}

export function okResult(probe: ProbeResult['probe'], hops = syntheticHops()): ProbeResult {
  const last = hops[hops.length - 1]!;
  return {
    sourceId: null,
    status: 'ok',
    probe,
    resolvedAddress: TARGET_ADDRESS,
    reached: true,
    lossPct: last.lossPct,
    rttAvgMs: last.rttAvgMs,
    rttWorstMs: last.rttWorstMs,
    hops,
  };
}

export class FakeProbeProvider implements ProbeProvider {
  readonly key = 'fake';
  readonly created: { ref: string; request: CreateMeasurementRequest }[] = [];
  readonly fetched: string[] = [];
  limitsCalls = 0;
  listCalls = 0;
  /** Every createMeasurement call, including ones that threw. */
  createCalls = 0;
  /** Delay before getLimits answers (or rejects). */
  limitsDelayMs = 0;
  /** Thrown by the next createMeasurement calls, in order. */
  createErrors: Error[] = [];
  /** Per providerRef: what fetchResult returns. Defaults to every selector answering ok. */
  results = new Map<string, FetchResult | ((request: CreateMeasurementRequest) => FetchResult)>();
  /** Results reversed relative to the location order, as a provider may do. */
  reverseResults = false;

  constructor(
    public probes: ProbeInfo[],
    public limits: ProbeLimits | Error = { remaining: 1_000_000, limitPerHour: 1_000_000, resetAt: null },
  ) {}

  async listProbes(): Promise<ProbeInfo[]> {
    this.listCalls += 1;
    return this.probes;
  }

  async getLimits(): Promise<ProbeLimits> {
    this.limitsCalls += 1;
    if (this.limitsDelayMs > 0) await new Promise((r) => setTimeout(r, this.limitsDelayMs));
    if (this.limits instanceof Error) throw this.limits;
    return this.limits;
  }

  async createMeasurement(request: CreateMeasurementRequest): Promise<{ providerRef: string; raw: unknown }> {
    this.createCalls += 1;
    const err = this.createErrors.shift();
    if (err) throw err;
    const ref = `fake-${this.created.length + 1}`;
    this.created.push({ ref, request });
    return { providerRef: ref, raw: { id: ref, probesCount: request.probes.length } };
  }

  async fetchResult(providerRef: string): Promise<FetchResult> {
    this.fetched.push(providerRef);
    const created = this.created.find((c) => c.ref === providerRef);
    const canned = this.results.get(providerRef);
    if (canned) return typeof canned === 'function' ? canned(created!.request) : canned;
    if (!created) return { status: 'failed', raw: null, error: 'unknown measurement' };
    const results = created.request.probes.map((p) =>
      okResult({ asn: p.asn ?? null, city: p.city, country: p.country ?? null, network: `net-${p.asn ?? 'x'}` }),
    );
    if (this.reverseResults) results.reverse();
    return { status: 'finished', raw: { id: providerRef, results: results.length }, results };
  }
}

export const rateLimited = (retryAt: string | null) => new RateLimitedError('rate limited', retryAt);

/** An error shaped like a provider HTTP error with a status code. */
export const httpError = (status: number) => Object.assign(new Error(`HTTP ${status}`), { status });

/** An error like a request timeout: no status, outcome unknown. */
export const timeoutError = () => Object.assign(new Error('no response within 15000 ms'), { name: 'ProviderTimeoutError', retryable: true });
