import type { BgpStreamProvider } from '@routemon/contracts';
import { RisLiveProvider } from './client';

export {
  RisLiveProvider,
  workersConnector,
  CLIENT_NAME,
  DEFAULT_URL,
  DEFAULT_PING_MS,
  DEFAULT_IDLE_MS,
  DEFAULT_CONNECT_TIMEOUT_MS,
  type Connector,
  type RisLiveOptions,
  type SocketLike,
  type TimerApi,
} from './client';
export { parseRisMessage, subscribeMessages } from './map';

/** Set to "false" to switch the stream off in an environment. */
export const ENABLE_VAR = 'RIS_LIVE_ENABLED';

/**
 * Builds the BGP stream provider. The stream needs no secret; it is available in any deployed
 * environment (ENVIRONMENT is set) unless RIS_LIVE_ENABLED is "false". Returns null otherwise,
 * e.g. in tests that pass an empty environment.
 */
export function create(env: Record<string, unknown>): BgpStreamProvider | null {
  const environment = env.ENVIRONMENT;
  if (typeof environment !== 'string' || environment === '') return null;
  if (String(env[ENABLE_VAR] ?? '').trim().toLowerCase() === 'false') return null;
  return new RisLiveProvider();
}
