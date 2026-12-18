import type { ProbeProvider } from '@routemon/contracts';

/**
 * Owned by the collector agent. Replace this stub with the real adapter.
 * Return null when the provider is not configured (e.g. its secret is missing).
 */
export function create(_env: Record<string, unknown>): ProbeProvider | null {
  return null;
}
