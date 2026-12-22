import type { AsnNameLookup, BgpPollProvider, OriginLookup } from '@routemon/contracts';
import { RadarProvider } from './client';
import { createRadarLookups } from './lookups';

export {
  RadarProvider,
  RadarHttpError,
  RadarTimeoutError,
  DEFAULT_BASE_URL,
  DEFAULT_RETRY_AFTER_SECONDS,
  DEFAULT_TIMEOUT_MS,
  USER_AGENT,
  type FetchLike,
  type RadarOptions,
} from './client';
export {
  LOOKUP_DEFAULTS,
  TtlCache,
  createRadarLookups,
  entityName,
  isGlobalAddress,
  isolateLookupState,
  longestMatch,
  newLookupState,
  resetLookupState,
  type LookupOptions,
  type LookupState,
  type RadarGet,
} from './lookups';
export { cidrWithin, flatPath, isoOrNull, mapPrefixesWithin, mapRoutes, originOf } from './map';

/** Worker secret holding the API token. */
export const TOKEN_SECRET = 'RADAR_API_TOKEN';

/**
 * Builds the BGP poll provider from the Worker environment. Returns null when the token secret
 * is not set, so a deployment without it polls nothing instead of failing.
 */
export function create(env: Record<string, unknown>): BgpPollProvider | null {
  return createAll(env)?.bgpPoll ?? null;
}

/**
 * Builds the poll provider and the enrichment lookups on one client. The lookups object fills
 * both the origin and the ASN-name slots; its caches and rate-limit breaker are isolate-wide.
 * Null when the token secret is not set.
 */
export function createAll(env: Record<string, unknown>): { bgpPoll: BgpPollProvider; lookups: OriginLookup & AsnNameLookup } | null {
  const token = env[TOKEN_SECRET];
  if (typeof token !== 'string' || token.trim() === '') return null;
  const client = new RadarProvider({ token: token.trim() });
  return { bgpPoll: client, lookups: createRadarLookups(client) };
}
