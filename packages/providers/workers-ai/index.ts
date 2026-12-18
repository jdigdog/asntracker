import type { Narrator } from '@routemon/contracts';

/**
 * Owned by the ai agent. Replace this stub with the real adapter.
 * Return null when the provider is not configured (e.g. its secret is missing).
 */
export function create(_env: Record<string, unknown>): Narrator | null {
  return null;
}
