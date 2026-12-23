import { cidrLength, cidrWithin, type Asn, type BgpState, type OriginLookup, type OriginLookupOptions, type WatchedPrefix } from '@routemon/contracts';

/**
 * Origin lookup for hop enrichment that prefers the campaign's own BGP state.
 *
 * - An address inside an active watched prefix gets the top origin (by peer share, then lowest
 *   ASN) of the most specific such prefix's latest poll before the measurement time, if that
 *   poll is at most `ownStateMaxAgeMs` old. During a window that state is minutes old, which
 *   matters because the target hop's origin is exactly what the migration changes.
 * - Otherwise the address goes to the fallback routing-table lookup. If the address is inside
 *   one of the campaign's published ranges (WatchedPrefix.parentRange), the fallback may only
 *   answer from a cache at most `campaignRangeMaxAgeMs` old, and `onRangeFallback` is told.
 *   Transit hops use the fallback with the caller's options.
 *
 * Failures are not swallowed: LookupFailedError from the fallback reaches the caller.
 */

export interface WatchedOriginSource {
  /** Every watched prefix of the message's campaign (inactive ones included). */
  watched(): Promise<readonly WatchedPrefix[]>;
  /** Latest polled state of a prefix strictly before `at`. */
  latest(prefix: string, at: string): Promise<BgpState | null>;
}

export interface WatchedOriginOptions {
  ownStateMaxAgeMs: number;
  campaignRangeMaxAgeMs: number;
  /** Called when an address inside a campaign range is answered by the fallback. */
  onRangeFallback?(address: string, detail: { prefix: string | null; reason: 'no_watched_prefix' | 'no_recent_state' }): void;
}

export function topOrigin(state: Pick<BgpState, 'origins'>): Asn | null {
  if (state.origins.length === 0) return null;
  return [...state.origins].sort((a, b) => b.peerShare - a.peerShare || a.asn - b.asn)[0]!.asn;
}

export function watchedOriginLookup(source: WatchedOriginSource, fallback: OriginLookup | null, options: WatchedOriginOptions): OriginLookup {
  return {
    async originAt(address: string, at: string, opts: OriginLookupOptions = {}): Promise<Asn | null> {
      const watched = await source.watched();
      const match = watched
        .filter((w) => w.active && cidrWithin(address, w.prefix))
        .sort((a, b) => cidrLength(b.prefix) - cidrLength(a.prefix))[0];
      if (match) {
        const state = await source.latest(match.prefix, at);
        if (state && Date.parse(at) - Date.parse(state.polledAt) <= options.ownStateMaxAgeMs) {
          const asn = topOrigin(state);
          if (asn !== null) return asn;
        }
      }
      // Rows the origin scan found outside the published ranges are their own parent: not a published range.
      const inRange = match !== undefined || watched.some((w) => !(w.origin === 'discovered' && w.parentRange === w.prefix) && cidrWithin(address, w.parentRange));
      if (inRange) options.onRangeFallback?.(address, { prefix: match?.prefix ?? null, reason: match ? 'no_recent_state' : 'no_watched_prefix' });
      if (!fallback) return null;
      return fallback.originAt(address, at, inRange ? { ...opts, maxAgeMs: options.campaignRangeMaxAgeMs } : opts);
    },
  };
}
