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
  /** Packets per hop (MTR) or in total (ping). */
  packets?: number;
}

export const DEFAULT_BASE_URL = 'https://api.globalping.io/v1';
export const DEFAULT_PACKETS = 3;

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

/** Request body for POST /v1/measurements: one location entry, limit 1, per source slot. */
export function measurementBody(request: CreateMeasurementRequest, packets = DEFAULT_PACKETS): Record<string, unknown> {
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

  constructor(private readonly options: GlobalpingOptions) {
    // Call fetch through a wrapper: an unbound global fetch throws in workerd.
    this.fetchFn = options.fetch ?? ((input, init) => fetch(input, init));
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, '');
    this.now = options.now ?? (() => new Date());
    this.packets = options.packets ?? DEFAULT_PACKETS;
  }

  private async request(method: 'GET' | 'POST', path: string, body?: unknown): Promise<{ res: Response; body: unknown }> {
    const headers: Record<string, string> = { accept: 'application/json', authorization: `Bearer ${this.options.token}` };
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await this.fetchFn(`${this.baseUrl}${path}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const parsed = await readBody(res);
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
    const { body } = await this.request('POST', '/measurements', measurementBody(request, this.packets));
    const id = (body as { id?: unknown } | null)?.id;
    if (typeof id !== 'string' || id === '') throw new ProviderHttpError('POST /measurements: response has no id', 202, body);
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
