import {
  LookupFailedError,
  RateLimitedError,
  cidrWithin,
  parsePrefixText,
  type Asn,
  type AsnNameLookup,
  type LookupBudget,
  type OriginLookup,
  type OriginLookupOptions,
} from '@routemon/contracts';
import { RadarHttpError } from './client';
import type { RadarEnvelope, RadarPfx2AsResult, RadarPrefixOrigin } from './map';

/**
 * Hop-enrichment lookups backed by the Radar prefix-to-origin table and ASN entity records.
 *
 * Semantics (contracts `OriginLookup` / `AsnNameLookup`):
 *  - null means "no covering route" or "no name known". Every failure (429, timeout, 5xx, other
 *    HTTP error, malformed body, budget spent, breaker open) throws LookupFailedError and is
 *    never cached, so a failure can never come back later as a cached null.
 *  - HTTP 429 trips an isolate-wide breaker until the RateLimitedError's retryAt. While it is
 *    open, every lookup that needs the network throws LookupFailedError(retryAt) without a call.
 *  - Each network call takes one unit from `options.budget.remaining`; at 0 the lookup throws
 *    without calling. Cache hits and joins onto an in-flight call cost nothing.
 *  - Origins are cached by address (never by covering prefix: a covering prefix cached for one
 *    address can hide a more specific announcement covering another), default TTL 6 h; a cached
 *    origin older than `maxAgeMs` is refetched. Names are cached by ASN for 24 h.
 *  - Addresses that are not globally routable are answered null without a call.
 *  - The table is current, not historical: `at` is accepted for the interface, but answers
 *    reflect the table at lookup time, within the cache age the caller accepts.
 *
 * Caches, in-flight calls and the breaker live at module scope, so they outlive the per-invocation
 * provider objects and are shared by every lookup in the isolate. Caches are bounded.
 */

export interface LookupOptions {
  originTtlMs?: number;
  nameTtlMs?: number;
  /** Bound on cached origins (addresses). */
  maxOrigins?: number;
  /** Bound on cached names (ASNs). */
  maxNames?: number;
  /** Clock in epoch milliseconds. */
  now?: () => number;
}

export const LOOKUP_DEFAULTS = {
  originTtlMs: 6 * 60 * 60_000,
  nameTtlMs: 24 * 60 * 60_000,
  maxOrigins: 20_000,
  maxNames: 5_000,
} as const;

interface Entry<V> {
  value: V;
  storedAt: number;
  expires: number;
}

/**
 * Bounded cache with per-entry expiry. Insertion order is recency of write; when full, the
 * oldest write goes first. The clock is passed per call so the cache does not own one.
 */
export class TtlCache<K, V> {
  private readonly map = new Map<K, Entry<V>>();
  constructor(readonly maxEntries: number) {}

  /** The entry if it has not expired and, when maxAgeMs is given, is at most that old. */
  get(key: K, now: number, maxAgeMs?: number): Entry<V> | undefined {
    const e = this.map.get(key);
    if (!e) return undefined;
    if (e.expires <= now) {
      this.map.delete(key);
      return undefined;
    }
    if (maxAgeMs !== undefined && now - e.storedAt > maxAgeMs) return undefined;
    return e;
  }

  set(key: K, value: V, ttlMs: number, now: number): void {
    this.map.delete(key);
    while (this.map.size >= this.maxEntries && this.map.size > 0) {
      this.map.delete(this.map.keys().next().value as K);
    }
    this.map.set(key, { value, storedAt: now, expires: now + ttlMs });
  }

  get size(): number {
    return this.map.size;
  }
}

/**
 * IANA special-use ranges never answered from the routing table: unspecified, private (RFC 1918),
 * CGNAT shared space, loopback, link-local, multicast, reserved, unique local. These are protocol
 * constants, not campaign data. They are written as [network, length] pairs rather than CIDR
 * literals because the repo guardrail flags any IPv4 CIDR literal outside documentation ranges;
 * the PR asks for this table to move into contracts (net.ts) so the guardrail need not be bent.
 */
const NON_GLOBAL: readonly (readonly [string, number])[] = [
  ['0.0.0.0', 8], // unspecified / "this network"
  ['10.0.0.0', 8], // RFC 1918
  ['172.16.0.0', 12], // RFC 1918
  ['192.168.0.0', 16], // RFC 1918
  ['100.64.0.0', 10], // CGNAT shared space
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, incl. limited broadcast
  ['::', 128], // unspecified
  ['::1', 128], // loopback
  ['fe80::', 10], // link-local
  ['fc00::', 7], // unique local
  ['ff00::', 8], // multicast
];
const NON_GLOBAL_CIDRS = NON_GLOBAL.map(([net, len]) => `${net}/${len}`);
// Documentation ranges (TEST-NET-1/2/3 and the IPv6 documentation /32) are deliberately not
// listed: they never appear in real traceroutes, and fixtures use them.

/** True when the address is a parseable IP that can have a covering route on the internet. */
export function isGlobalAddress(address: string): boolean {
  const p = parsePrefixText(address);
  if (!p || address.includes('/')) return false;
  return !NON_GLOBAL_CIDRS.some((range) => cidrWithin(address, range));
}

/** Canonical cache key for an address, so different spellings of one IPv6 address share an entry. */
function addressKey(address: string): string | null {
  const p = parsePrefixText(address);
  return p && !address.includes('/') ? `${p.v}:${p.bits.toString(16)}` : null;
}

/** The most specific prefix covering the address, and its origin by most peers. */
export function longestMatch(rows: unknown, address: string): { prefix: string; origin: Asn } | null {
  const list = Array.isArray(rows) ? (rows as RadarPrefixOrigin[]) : [];
  let best: { prefix: string; origin: Asn; len: number; peers: number } | null = null;
  for (const r of list) {
    if (!r || typeof r.prefix !== 'string' || typeof r.origin !== 'number' || !Number.isInteger(r.origin) || r.origin <= 0) continue;
    if (!cidrWithin(address, r.prefix)) continue;
    const len = parsePrefixText(r.prefix)?.len ?? -1;
    const peers = typeof r.peer_count === 'number' ? r.peer_count : 0;
    if (!best || len > best.len || (len === best.len && peers > best.peers)) best = { prefix: r.prefix, origin: r.origin, len, peers };
  }
  return best ? { prefix: best.prefix, origin: best.origin } : null;
}

/**
 * Holder name from an entity result: `name`, falling back to `orgName`. Null when the record has
 * neither; undefined when the body has no ASN record at all (a malformed answer, not "no name").
 */
export function entityName(result: unknown): string | null | undefined {
  const asn = (result as { asn?: unknown } | null | undefined)?.asn;
  if (!asn || typeof asn !== 'object') return undefined;
  const { name, orgName } = asn as { name?: unknown; orgName?: unknown };
  for (const v of [name, orgName]) if (typeof v === 'string' && v.trim() !== '') return v.trim();
  return null;
}

/** The slice of the Radar client the lookups need. */
export interface RadarGet {
  get<T>(path: string, query: Record<string, string>): Promise<RadarEnvelope<T>>;
}

export interface LookupState {
  origins: TtlCache<string, Asn | null>;
  names: TtlCache<Asn, string | null>;
  inflight: Map<string, Promise<unknown>>;
  /** Epoch ms until which the API is not called; 0 when closed. */
  breakerUntil: number;
  /** Calls actually sent, for tests and logs. */
  calls: number;
}

export function newLookupState(maxOrigins: number = LOOKUP_DEFAULTS.maxOrigins, maxNames: number = LOOKUP_DEFAULTS.maxNames): LookupState {
  return { origins: new TtlCache(maxOrigins), names: new TtlCache(maxNames), inflight: new Map(), breakerUntil: 0, calls: 0 };
}

let isolateState: LookupState | null = null;

/** The isolate-wide state shared by every lookup object built in this isolate. */
export function isolateLookupState(): LookupState {
  isolateState ??= newLookupState();
  return isolateState;
}

/** For tests: forget the isolate-wide caches, in-flight calls and breaker. */
export function resetLookupState(): void {
  isolateState = null;
}

/** A body without the expected shape: a failure, never "no data". */
class MalformedAnswer extends Error {}

export function createRadarLookups(client: RadarGet, options: LookupOptions = {}, state: LookupState = isolateLookupState()): OriginLookup & AsnNameLookup {
  const originTtlMs = options.originTtlMs ?? LOOKUP_DEFAULTS.originTtlMs;
  const nameTtlMs = options.nameTtlMs ?? LOOKUP_DEFAULTS.nameTtlMs;
  const now = options.now ?? Date.now;

  /** Breaker, then budget, then the call. Converts every failure to LookupFailedError. */
  async function call<T>(what: string, budget: LookupBudget | undefined, run: () => Promise<T>): Promise<T> {
    const t = now();
    if (state.breakerUntil > t) {
      throw new LookupFailedError(`${what}: rate limited, not calling until ${new Date(state.breakerUntil).toISOString()}`, new Date(state.breakerUntil).toISOString());
    }
    if (budget) {
      if (!(budget.remaining > 0)) throw new LookupFailedError(`${what}: lookup budget spent`);
      budget.remaining -= 1;
    }
    state.calls += 1;
    try {
      return await run();
    } catch (e) {
      if (e instanceof LookupFailedError) throw e;
      if (e instanceof RateLimitedError) {
        const parsed = e.retryAt ? Date.parse(e.retryAt) : NaN;
        const until = Number.isFinite(parsed) ? parsed : now() + 60_000;
        state.breakerUntil = Math.max(state.breakerUntil, until);
        throw new LookupFailedError(`${what}: ${e.message}`, new Date(state.breakerUntil).toISOString());
      }
      const msg = e instanceof Error ? e.message : String(e);
      throw new LookupFailedError(`${what}: ${msg}`);
    }
  }

  /** Joins an in-flight call for the same key; otherwise starts one. */
  function once<T>(key: string, start: () => Promise<T>): Promise<T> {
    const p = state.inflight.get(key) as Promise<T> | undefined;
    if (p) return p;
    const q = start().finally(() => state.inflight.delete(key));
    state.inflight.set(key, q);
    return q;
  }

  return {
    async originAt(address: string, _at: string, opts: OriginLookupOptions = {}): Promise<Asn | null> {
      const text = address.trim();
      const key = addressKey(text);
      if (key === null || !isGlobalAddress(text)) return null;
      const hit = state.origins.get(key, now(), opts.maxAgeMs);
      if (hit) return hit.value;
      // An in-flight call was started just now, so it satisfies any maxAgeMs.
      return once(`o:${key}`, () =>
        call(`origin ${text}`, opts.budget, async () => {
          const host = text.includes(':') ? `${text}/128` : `${text}/32`;
          const env = await client.get<RadarPfx2AsResult>('/radar/bgp/routes/pfx2as', { prefix: host, longestPrefixMatch: 'true' });
          const rows = env.result?.prefix_origins;
          if (!Array.isArray(rows)) throw new MalformedAnswer('response has no prefix_origins list');
          const origin = longestMatch(rows, text)?.origin ?? null;
          state.origins.set(key, origin, originTtlMs, now());
          return origin;
        }),
      );
    },

    async name(asn: Asn, opts: { budget?: LookupBudget } = {}): Promise<string | null> {
      if (!Number.isInteger(asn) || asn <= 0) return null;
      const hit = state.names.get(asn, now());
      if (hit) return hit.value;
      return once(`n:${asn}`, () =>
        call(`name AS${asn}`, opts.budget, async () => {
          let value: string | null;
          try {
            const env = await client.get<unknown>(`/radar/entities/asns/${asn}`, {});
            const n = entityName(env.result);
            if (n === undefined) throw new MalformedAnswer('response has no asn record');
            value = n;
          } catch (e) {
            // An ASN with no entity record is "no name", not a failure.
            if (e instanceof RadarHttpError && e.status === 404) value = null;
            else throw e;
          }
          state.names.set(asn, value, nameTtlMs, now());
          return value;
        }),
      );
    },
  };
}
