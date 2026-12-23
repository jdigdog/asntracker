import type { Campaign, Region, api } from '@routemon/contracts';
import { createContext } from 'preact';
import { useContext } from 'preact/hooks';
import type { AsnDirectory } from '../lib/asnDirectory';
import type { Theme, ThemeName } from '../theme/tokens';
import type { AnnouncementsState } from './announcements';
import type { MeshCache } from './meshCache';
import type { Query, Route } from './router';

export interface AppState {
  route: Route;
  me: api.MeResponse;
  isAdmin: boolean;
  /** Server time (from /api/health); defaults and "now" are relative to it. */
  now: string;
  campaigns: Campaign[];
  campaign: Campaign;
  regions: Region[];
  /** False until the campaign's regions have loaded. */
  regionsLoaded: boolean;
  range: { from: string; to: string };
  theme: Theme;
  themeName: ThemeName;
  setTheme(name: ThemeName): void;
  /** href for a view, keeping campaign and time range. */
  link(path: string, extra?: Query): string;
  go(path: string, extra?: Query, options?: { replace?: boolean }): void;
  setRange(range: { from: string; to: string }): void;
  /** Mesh at an instant, cached in the shell (see meshCache.ts). */
  mesh: MeshCache;
  /** ASN names and roles, cached per campaign for the session (see lib/asnDirectory.ts). */
  asnDirectory: AsnDirectory;
  /** Announcements of the region ASNs, polled by the shell for the tab flag. */
  announcements: AnnouncementsState;
}

export const AppContext = createContext<AppState | null>(null);

export function useApp(): AppState {
  const s = useContext(AppContext);
  if (!s) throw new Error('useApp outside AppContext');
  return s;
}
