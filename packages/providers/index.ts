import type { Providers } from '@routemon/contracts';
import { create as createProbe } from './globalping/index';
import { createAll as createRadar } from './radar/index';
import { create as createBgpStream } from './ris-live/index';
import { create as createNarrator } from './workers-ai/index';

/**
 * Builds every provider from the Worker environment. This is the only place the worker
 * learns which concrete provider fills each slot; modules only see the contracts interfaces.
 * Each provider reads its own secrets and bindings from env and returns null when absent.
 */
export function createProviders(env: Record<string, unknown>): Providers {
  const radar = createRadar(env);
  return {
    probe: createProbe(env),
    bgpPoll: radar?.bgpPoll ?? null,
    bgpStream: createBgpStream(env),
    narrator: createNarrator(env),
    // One lookups object fills both enrichment slots, on the same client as the poller.
    origins: radar?.lookups ?? null,
    asnNames: radar?.lookups ?? null,
  };
}
