import type { Providers } from '@routemon/contracts';
import { create as createProbe } from './globalping/index';
import { create as createBgpPoll } from './radar/index';
import { create as createBgpStream } from './ris-live/index';
import { create as createNarrator } from './workers-ai/index';

/**
 * Builds every provider from the Worker environment. This is the only place the worker
 * learns which concrete provider fills each slot; modules only see the contracts interfaces.
 * Each provider reads its own secrets and bindings from env and returns null when absent.
 */
export function createProviders(env: Record<string, unknown>): Providers {
  return {
    probe: createProbe(env),
    bgpPoll: createBgpPoll(env),
    bgpStream: createBgpStream(env),
    narrator: createNarrator(env),
    // Enrichment lookups: filled by the routing-table provider once it implements them.
    origins: null,
    asnNames: null,
  };
}
