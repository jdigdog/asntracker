import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

/**
 * Typed access to the fixture files. Tests only (uses node:fs).
 *
 *   loadFixture('probe/globalping/mtr-tcp-clean.json')
 */

export const FIXTURES_DIR = fileURLToPath(new URL('./', import.meta.url));

/** Envelope of every provider fixture. */
export const ProviderFixture = z.object({
  /** True when hand-built to the provider's documented shape rather than recorded. */
  synthetic: z.boolean(),
  description: z.string().min(10),
  /** URL of the documentation the shape follows. */
  documentedShape: z.url(),
  /** Inputs the mapping needs besides the response (campaign ASNs, target, now, ...). */
  context: z.record(z.string(), z.unknown()),
  /** The provider payload, exactly as the provider would send it. */
  response: z.unknown(),
  /** What the provider adapter must return for this response, in contract shapes. */
  expected: z.unknown(),
});
export type ProviderFixture = z.infer<typeof ProviderFixture>;

export function loadJson<T = unknown>(path: string): T {
  return JSON.parse(readFileSync(join(FIXTURES_DIR, path), 'utf8')) as T;
}

export function loadFixture(path: string): ProviderFixture {
  return ProviderFixture.parse(loadJson(path));
}

/** Every .json file under fixtures/, as paths relative to it. */
export function listFixtures(sub = ''): string[] {
  const root = join(FIXTURES_DIR, sub);
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (name.endsWith('.json')) out.push(relative(FIXTURES_DIR, p));
    }
  };
  walk(root);
  return out;
}

export const PROBE_FIXTURES = 'probe/globalping';
export const BGP_POLL_FIXTURES = 'bgp/radar';
export const BGP_STREAM_FIXTURES = 'bgp/ris-live';
export const WINDOW_SCENARIO = 'scenarios/window-basic';

export function loadScenario() {
  return {
    scenario: loadJson<Record<string, unknown>>(`${WINDOW_SCENARIO}/scenario.json`),
    expectedEvents: loadJson<Record<string, unknown>>(`${WINDOW_SCENARIO}/expected-events.json`),
    expectedIncidents: loadJson<Record<string, unknown>>(`${WINDOW_SCENARIO}/expected-incidents.json`),
  };
}
