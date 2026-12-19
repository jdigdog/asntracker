import type { api } from '@routemon/contracts';
import { call } from '../api/client';
import { ms } from '../lib/time';

/** How many mesh snapshots the shell keeps (the scrubber moves through instants). */
const CAPACITY = 24;

export type MeshLoader = (campaignId: string, at: string, signal?: AbortSignal) => Promise<api.MeshResponse>;

export interface MeshCache {
  /** The mesh at an instant. */
  at: MeshLoader;
  /**
   * Sources, targets and regions of a campaign, for names and target states. These do not depend
   * on the instant (targets are listed as they are now), so any cached mesh of the campaign
   * serves; only when there is none is the mesh read at `fallbackAt`.
   */
  names: MeshLoader;
}

/** Rejects with an AbortError when the caller's signal aborts; the shared request runs on. */
function withSignal<T>(p: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return p;
  if (signal.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new DOMException('Aborted', 'AbortError'));
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (e: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(e as Error);
      },
    );
  });
}

/**
 * Mesh reads shared across views, one request per campaign and instant. The mesh view and the
 * region timeline (which needs only source and target names and states) read through it, so
 * moving from one to the other does not fetch the whole mesh again. Failed reads are dropped so
 * a retry asks the server again.
 */
export function createMeshCache(load: MeshLoader = (campaignId, at) => call('getMesh', { query: { campaignId, at } })): MeshCache {
  const entries = new Map<string, Promise<api.MeshResponse>>();
  const at: MeshLoader = (campaignId, at, signal) => {
    const key = `${campaignId}|${ms(at)}`;
    let p = entries.get(key);
    if (p) {
      entries.delete(key); // move to the newest position
      entries.set(key, p);
    } else {
      p = load(campaignId, at);
      entries.set(key, p);
      p.catch(() => {
        if (entries.get(key) === p) entries.delete(key);
      });
      while (entries.size > CAPACITY) entries.delete(entries.keys().next().value!);
    }
    return withSignal(p, signal);
  };
  const names: MeshLoader = (campaignId, fallbackAt, signal) => {
    const cached = [...entries].reverse().find(([k]) => k.startsWith(`${campaignId}|`));
    return cached ? withSignal(cached[1], signal) : at(campaignId, fallbackAt, signal);
  };
  return { at, names };
}
