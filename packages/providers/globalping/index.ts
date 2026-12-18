import type { ProbeProvider } from '@routemon/contracts';
import { GlobalpingProvider } from './client';

export {
  GlobalpingProvider,
  ProviderHttpError,
  ProviderTimeoutError,
  measurementBody,
  DEFAULT_BASE_URL,
  DEFAULT_PACKETS,
  MAX_PACKETS,
  MIN_PACKETS,
  packetCount,
  DEFAULT_TIMEOUT_MS,
  USER_AGENT,
  type GlobalpingOptions,
  type FetchLike,
} from './client';
export { mapHop, mapLimits, mapMeasurement, mapProbe, mapProbeResult } from './map';

/** Worker secret holding the API token. */
export const TOKEN_SECRET = 'GLOBALPING_TOKEN';

/**
 * Builds the data-plane probe provider from the Worker environment. Returns null when the token
 * secret is not set, so a deployment without it collects nothing instead of failing.
 */
export function create(env: Record<string, unknown>): ProbeProvider | null {
  const token = env[TOKEN_SECRET];
  if (typeof token !== 'string' || token.trim() === '') return null;
  return new GlobalpingProvider({ token: token.trim() });
}
