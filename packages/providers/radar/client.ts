import { RateLimitedError, type BgpPollProvider, type BgpStateInput, type RoutesContext } from '@routemon/contracts';
import { mapOriginatedBy, mapPrefixesWithin, mapRoutes, type RadarEnvelope, type RadarPfx2AsResult, type RadarRoutesResult } from './map';

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface RadarOptions {
  /** API token with Radar read permission. */
  token: string;
  fetch?: FetchLike;
  baseUrl?: string;
  now?: () => Date;
  /** Per-request timeout, covering the response body too. */
  timeoutMs?: number;
}

export const DEFAULT_BASE_URL = 'https://api.cloudflare.com/client/v4';
export const DEFAULT_TIMEOUT_MS = 10_000;
/** Generic client identification; carries no account or personal details. */
export const USER_AGENT = 'routemon-bgp/1.0';
/** Back-off used on 429 when the response carries no Retry-After. */
export const DEFAULT_RETRY_AFTER_SECONDS = 120;

export class RadarHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: unknown,
  ) {
    super(message);
    this.name = 'RadarHttpError';
  }
}

export class RadarTimeoutError extends Error {
  readonly retryable = true;
  readonly timeout = true;
  constructor(message: string) {
    super(message);
    this.name = 'RadarTimeoutError';
  }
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

function errorMessage(body: unknown, fallback: string): string {
  const errs = (body as RadarEnvelope<unknown> | null)?.errors;
  const msg = Array.isArray(errs) ? errs.map((e) => e?.message).filter((m) => typeof m === 'string' && m !== '').join('; ') : '';
  return msg || fallback;
}

function retryAfterSeconds(res: Response): number | null {
  const v = res.headers.get('retry-after');
  if (v === null) return null;
  if (/^\d+$/.test(v.trim())) return Number(v.trim());
  const t = Date.parse(v);
  return Number.isFinite(t) ? Math.max(0, Math.ceil((t - Date.now()) / 1000)) : null;
}

/**
 * Cloudflare Radar BGP adapter: real-time routes per prefix and the prefix-to-origin table.
 * Every call has a timeout; HTTP 429 raises RateLimitedError with the time to retry at, so the
 * caller can stop polling until then.
 */
export class RadarProvider implements BgpPollProvider {
  readonly key = 'radar';
  private readonly fetchFn: FetchLike;
  private readonly baseUrl: string;
  private readonly now: () => Date;
  private readonly timeoutMs: number;

  constructor(private readonly options: RadarOptions) {
    // Call fetch through a wrapper: an unbound global fetch throws in workerd.
    this.fetchFn = options.fetch ?? ((input, init) => fetch(input, init));
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, '');
    this.now = options.now ?? (() => new Date());
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  private async withTimeout<T>(what: string, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const err = new RadarTimeoutError(`${what}: no response within ${this.timeoutMs} ms`);
        controller.abort(err);
        reject(err);
      }, this.timeoutMs);
    });
    try {
      return await Promise.race([run(controller.signal), timedOut]);
    } catch (e) {
      if (controller.signal.aborted && controller.signal.reason instanceof RadarTimeoutError) throw controller.signal.reason;
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * One GET against the API, with timeout. Throws RateLimitedError on 429, RadarTimeoutError on
   * timeout and RadarHttpError on any other non-2xx or an unsuccessful envelope. Public so the
   * enrichment lookups can share this client (and its token) instead of building their own.
   */
  async get<T>(path: string, query: Record<string, string>): Promise<RadarEnvelope<T>> {
    const qs = new URLSearchParams({ ...query, format: 'json' }).toString();
    const what = `GET ${path}`;
    const { res, body } = await this.withTimeout(what, async (signal) => {
      const res = await this.fetchFn(`${this.baseUrl}${path}?${qs}`, {
        method: 'GET',
        headers: { accept: 'application/json', authorization: `Bearer ${this.options.token}`, 'user-agent': USER_AGENT },
        signal,
      });
      return { res, body: await readBody(res) };
    });
    if (res.status === 429) {
      const after = retryAfterSeconds(res) ?? DEFAULT_RETRY_AFTER_SECONDS;
      throw new RateLimitedError(`${what}: ${errorMessage(body, 'rate limited')}`, new Date(this.now().getTime() + after * 1000).toISOString());
    }
    if (!res.ok) throw new RadarHttpError(`${what}: HTTP ${res.status}: ${errorMessage(body, res.statusText)}`, res.status, body);
    const env = body as RadarEnvelope<T> | null;
    if (!env || typeof env !== 'object' || env.success === false) {
      throw new RadarHttpError(`${what}: unsuccessful response: ${errorMessage(body, 'no result')}`, res.status, body);
    }
    return env;
  }

  async routesForPrefix(prefix: string, context: RoutesContext): Promise<{ state: BgpStateInput; raw: unknown }> {
    const env = await this.get<RadarRoutesResult>('/radar/bgp/routes/realtime', { prefix });
    return { state: mapRoutes(env.result, prefix, context, this.now), raw: env };
  }

  async prefixesWithin(range: string): Promise<string[]> {
    const env = await this.get<RadarPfx2AsResult>('/radar/bgp/routes/pfx2as', { prefix: range, longestPrefixMatch: 'false' });
    return mapPrefixesWithin(env.result, range);
  }

  async prefixesOriginatedBy(asn: number): Promise<string[]> {
    const env = await this.get<RadarPfx2AsResult>('/radar/bgp/routes/pfx2as', { origin: String(asn) });
    return mapOriginatedBy(env.result, asn);
  }
}
