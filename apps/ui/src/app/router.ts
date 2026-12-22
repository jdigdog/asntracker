import { useEffect, useState } from 'preact/hooks';

/**
 * Hash routing (#/path?query). The Worker serves index.html for unknown paths too, but hash
 * routes keep deep links working from any static host and never reach /api.
 */

export interface Route {
  path: string;
  segments: string[];
  query: Record<string, string>;
}

export function parseHash(hash: string): Route {
  const raw = hash.replace(/^#/, '') || '/';
  const [p, qs = ''] = raw.split('?', 2) as [string, string?];
  const path = p.startsWith('/') ? p : `/${p}`;
  const segments = path.split('/').filter(Boolean).map((s) => decodeURIComponent(s));
  const query: Record<string, string> = {};
  for (const [k, v] of new URLSearchParams(qs)) query[k] = v;
  return { path, segments, query };
}

/** The sign-in entry: a real path that the Access application covers when the site is public. */
export const SIGN_IN_PATH = '/admin';

/**
 * After signing in at /admin, the Worker serves the app at that path. Returns the URL that
 * shows the admin view at the site root instead, or null when no move is needed.
 */
export function signInLanding(pathname: string, hash: string): string | null {
  if (pathname !== SIGN_IN_PATH && !pathname.startsWith(`${SIGN_IN_PATH}/`)) return null;
  const route = hash.replace(/^#/, '');
  return `/#${route.startsWith('/') && route !== '/' ? route : '/admin'}`;
}

export type Query = Record<string, string | number | null | undefined>;

export function href(path: string, query: Query = {}): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
  const s = qs.toString();
  return `#${path}${s ? `?${s}` : ''}`;
}

export function navigate(path: string, query: Query = {}, options: { replace?: boolean } = {}) {
  const next = href(path, query);
  if (options.replace) {
    history.replaceState(null, '', next);
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  } else window.location.hash = next.slice(1);
}

export function useRoute(): Route {
  const [route, setRoute] = useState(() => parseHash(window.location.hash));
  useEffect(() => {
    const on = () => setRoute(parseHash(window.location.hash));
    window.addEventListener('hashchange', on);
    on();
    return () => window.removeEventListener('hashchange', on);
  }, []);
  return route;
}
