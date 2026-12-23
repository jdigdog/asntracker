import type { api } from '@routemon/contracts';
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { call } from '../api/client';

/** How often the shell asks for announcements, so the tab flag stays current on every page. */
export const ANNOUNCEMENTS_POLL_MS = 60_000;

const seenKey = (campaignId: string) => `routemon.announcements.seen.${campaignId}`;

export interface AnnouncementsState {
  data: api.AsnAnnouncementsResponse | undefined;
  error: Error | undefined;
  /** True when any region ASN is announced now: the tab shows its flag. */
  alert: boolean;
  /** True when an announcement started after the user last opened the tab. */
  unseen: boolean;
  reload(): void;
  /** Records the newest announcement as seen (called by the announcements view). */
  markSeen(): void;
}

function readSeen(campaignId: string): string | null {
  try {
    return localStorage.getItem(seenKey(campaignId));
  } catch {
    return null;
  }
}

/**
 * Announcements of the campaign's region ASNs, polled by the shell. A failed poll keeps the
 * last answer, so the flag does not blink off on a network error.
 */
export function useAnnouncements(campaignId: string | undefined, pollMs = ANNOUNCEMENTS_POLL_MS): AnnouncementsState {
  const [data, setData] = useState<api.AsnAnnouncementsResponse | undefined>();
  const [error, setError] = useState<Error | undefined>();
  const [seen, setSeen] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const live = useRef(campaignId);
  live.current = campaignId;

  useEffect(() => {
    setData(undefined);
    setError(undefined);
    setSeen(campaignId ? readSeen(campaignId) : null);
  }, [campaignId]);

  useEffect(() => {
    if (!campaignId) return;
    const ctrl = new AbortController();
    const load = () => {
      if (typeof document !== 'undefined' && document.hidden) return;
      call('getAsnAnnouncements', { query: { campaignId }, signal: ctrl.signal }).then(
        (d) => {
          if (ctrl.signal.aborted || live.current !== campaignId) return;
          setData(d);
          setError(undefined);
        },
        (e: Error) => {
          if (!ctrl.signal.aborted && e.name !== 'AbortError') setError(e);
        },
      );
    };
    load();
    const timer = setInterval(load, pollMs);
    const onVisible = () => !document.hidden && load();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      ctrl.abort();
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [campaignId, pollMs, tick]);

  const latest = data?.latestFirstSeenAt ?? null;
  const markSeen = useCallback(() => {
    if (!campaignId || !latest) return;
    try {
      localStorage.setItem(seenKey(campaignId), latest);
    } catch {
      // Private mode: the flag just stays marked as new.
    }
    setSeen(latest);
  }, [campaignId, latest]);

  return {
    data,
    error,
    alert: (data?.announcingCount ?? 0) > 0,
    unseen: latest !== null && (seen === null || latest > seen),
    reload: useCallback(() => setTick((t) => t + 1), []),
    markSeen,
  };
}
