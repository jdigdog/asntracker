import type { BgpPollProvider } from '@routemon/contracts';
import { RadarProvider } from './client';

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
export { cidrWithin, flatPath, isoOrNull, mapPrefixesWithin, mapRoutes, originOf } from './map';

/** Worker secret holding the API token. */
export const TOKEN_SECRET = 'RADAR_API_TOKEN';

/**
 * Builds the BGP poll provider from the Worker environment. Returns null when the token secret
 * is not set, so a deployment without it polls nothing instead of failing.
 */
export function create(env: Record<string, unknown>): BgpPollProvider | null {
  const token = env[TOKEN_SECRET];
  if (typeof token !== 'string' || token.trim() === '') return null;
  return new RadarProvider({ token: token.trim() });
}
