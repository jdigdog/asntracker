import {
  RateLimitedError,
  type CreateMeasurementRequest,
  type FetchResult,
  type ProbeInfo,
  type ProbeLimits,
  type ProbeProvider,
  type ProbeSpec,
} from '@routemon/contracts';
import { isoSeconds, mapLimits, mapMeasurement, mapProbe, type GpLimits, type GpMeasurement, type GpProbeListEntry } from './map';

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface GlobalpingOptions {
  /** API token. Registered users get a higher hourly allowance than anonymous callers. */
  token: string;
  fetch?: FetchLike;
  baseUrl?: string;
  now?: () => Date;
  /**
   * Packets per hop (MTR) or in total (ping). Defaults to DEFAULT_PACKETS; values outside the
   * documented range are clamped into it. The number of packets does not change the cost: the
   * provider charges one test per probe, whatever the packet count.
   */
  packets?: number;
  /** Per-request timeout, covering the response body too. */
  timeoutMs?: number;
}

export const DEFAULT_BASE_URL = 'https://api.globalping.io/v1';
/** Documented range of measurementOptions.packets, for both MTR (per hop) and ping. */
export const MIN_PACKETS = 1;
export const MAX_PACKETS = 16;
/**
 * The documented maximum. With the provider default of 3 a hop's loss can only be 0, 33, 67 or
 * 100 per cent, too coarse for a loss threshold; 16 gives steps of 6.25 points.
 */
export const DEFAULT_PACKETS = MAX_PACKETS;
export const DEFAULT_TIMEOUT_MS = 15_000;
/** Generic client identification; carries no account or personal details. */
export const USER_AGENT = 'routemon-collector/1.0';

/** Thrown for HTTP errors other than rate limiting. */
export class ProviderHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: unknown,
  ) {
    super(message);
    this.name = 'ProviderHttpError';
  }
}

/**
 * Thrown when a request does not complete within the timeout. Retryable for reads. For a create
 * the outcome is unknown: the provider may have accepted the measurement.
 */
export class ProviderTimeoutError extends Error {
  readonly retryable = true;
  readonly timeout = true;
  constructor(message: string) {
    super(message);
    this.name = 'ProviderTimeoutError';
  }
}

/** A whole number of packets within the documented range; anything else falls back to the default. */
export function packetCount(packets: number | undefined): number {
  if (packets === undefined || !Number.isFinite(packets)) return DEFAULT_PACKETS;
  return Math.min(MAX_PACKETS, Math.max(MIN_PACKETS, Math.round(packets)));
}

/** Request body for POST /v1/measurements: one location entry, limit 1, per source slot. */
export function measurementBody(request: CreateMeasurementRequest, packets = DEFAULT_PACKETS): Record<string, unknown> {
  packets = packetCount(packets);
  return {
    type: request.spec.type,
    target: request.host,
    inProgressUpdates: false,
    locations: request.probes.map((p) => ({
      city: p.city,
      ...(p.country ? { country: p.country } : {}),
      ...(p.asn !== null && p.asn !== undefined ? { asn: p.asn } : {}),
      limit: 1,
    })),
    measurementOptions: measurementOptions(request.spec, packets),
  };
}

function measurementOptions(spec: ProbeSpec, packets: number): Record<string, unknown> {
  const withPort = spec.protocol !== 'ICMP' && spec.port !== null ? { port: spec.port } : {};
  if (spec.type === 'ping') {
    // Ping supports ICMP and TCP only.
    return { packets, ...(spec.protocol === 'TCP' ? { protocol: 'TCP', ...withPort } : {}) };
  }
  return { protocol: spec.protocol, packets, ...withPort };
}

const header = (res: Response, name: string) => res.headers.get(name);

function retryAfterSeconds(res: Response): number | null {
  for (const name of ['retry-after', 'x-ratelimit-reset']) {
    const v = header(res, name);
    if (v !== null && /^\d+$/.test(v.trim())) return Number(v.trim());
  }
  return null;
}

async function readBody(res: Response): Promise<unknown> {
  const text = await res.text();
  if (text === '') return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

export class GlobalpingProvider implements ProbeProvider {
  readonly key = 'globalping';
  private readonly fetchFn: FetchLike;
  private readonly baseUrl: string;
  private readonly now: () => Date;
  private readonly packets: number;
  private readonly timeoutMs: number;

  constructor(private readonly options: GlobalpingOptions) {
    // Call fetch through a wrapper: an unbound global fetch throws in workerd.
    this.fetchFn = options.fetch ?? ((input, init) => fetch(input, init));
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, '');
    this.now = options.now ?? (() => new Date());
    this.packets = packetCount(options.packets);
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /**
   * Runs one HTTP exchange under the timeout. The signal aborts the fetch; the race also covers
   * a fetch implementation that ignores the signal.
   */
  private async withTimeout<T>(what: string, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const err = new ProviderTimeoutError(`${what}: no response within ${this.timeoutMs} ms`);
        controller.abort(err);
        reject(err);
      }, this.timeoutMs);
    });
    try {
      return await Promise.race([run(controller.signal), timedOut]);
    } catch (e) {
      if (controller.signal.aborted) throw controller.signal.reason instanceof ProviderTimeoutError ? controller.signal.reason : e;
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  private async request(method: 'GET' | 'POST', path: string, body?: unknown): Promise<{ res: Response; body: unknown }> {
    const headers: Record<string, string> = {
      accept: 'application/json',
      authorization: `Bearer ${this.options.token}`,
      'user-agent': USER_AGENT,
    };
    if (body !== undefined) headers['content-type'] = 'application/json';
    const { res, parsed } = await this.withTimeout(`${method} ${path}`, async (signal) => {
      const res = await this.fetchFn(`${this.baseUrl}${path}`, {
        method,
        headers,
        signal,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      return { res, parsed: await readBody(res) };
    });
    if (res.status === 429) {
      const after = retryAfterSeconds(res);
      throw new RateLimitedError(errorMessage(parsed, 'rate limited'), after === null ? null : isoSeconds(this.now().getTime() + after * 1000));
    }
    if (!res.ok) throw new ProviderHttpError(`${method} ${path}: HTTP ${res.status}: ${errorMessage(parsed, res.statusText)}`, res.status, parsed);
    return { res, body: parsed };
  }

  async listProbes(): Promise<ProbeInfo[]> {
    const { body } = await this.request('GET', '/probes');
    return Array.isArray(body) ? (body as GpProbeListEntry[]).map(mapProbe) : [];
  }

  async getLimits(): Promise<ProbeLimits> {
    const { body } = await this.request('GET', '/limits');
    return mapLimits((body ?? {}) as GpLimits, this.now().getTime());
  }

  async createMeasurement(request: CreateMeasurementRequest): Promise<{ providerRef: string; raw: unknown }> {
    if (request.probes.length === 0) throw new Error('createMeasurement: no probes selected');
    const { res, body } = await this.request('POST', '/measurements', measurementBody(request, this.packets));
    const id = (body as { id?: unknown } | null)?.id;
    // Accepted (2xx) but unusable: the status tells the caller the provider may be running it.
    if (typeof id !== 'string' || id === '') throw new ProviderHttpError('POST /measurements: response has no id', res.status, body);
    return { providerRef: id, raw: body };
  }

  async fetchResult(providerRef: string): Promise<FetchResult> {
    try {
      const { body } = await this.request('GET', `/measurements/${encodeURIComponent(providerRef)}`);
      return mapMeasurement(body as GpMeasurement);
    } catch (e) {
      // Measurements expire on the provider; a missing one will never finish.
      if (e instanceof ProviderHttpError && e.status === 404) return { status: 'failed', raw: e.body, error: e.message };
      throw e;
    }
  }
}

function errorMessage(body: unknown, fallback: string): string {
  const msg = (body as { error?: { message?: unknown } } | null)?.error?.message;
  return typeof msg === 'string' && msg !== '' ? msg : fallback;
}
