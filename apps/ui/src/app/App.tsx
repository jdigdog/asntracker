import type { Campaign, Region, api } from '@routemon/contracts';
import { useCallback, useEffect, useMemo, useState } from 'preact/hooks';
import { call } from '../api/client';
import { LazyView } from '../components/LazyView';
import { ViewState } from '../components/ViewState';
import { createAsnDirectory } from '../lib/asnDirectory';
import { HOUR, toIso } from '../lib/time';
import { applyTheme, preferredTheme, storeTheme } from '../theme/apply';
import { THEMES, type ThemeName } from '../theme/tokens';
import { useAnnouncements } from './announcements';
import { AppContext, useApp, type AppState } from './context';
import { createMeshCache } from './meshCache';
import { SIGN_IN_PATH, href, navigate, useRoute, type Query } from './router';
import { slots } from './slots';
import { TimeRangeControl } from './TimeRangeControl';
import { loadAdmin, loadAnnouncements, loadDrill, loadIncident, loadIncidents, loadMesh, loadReport, loadTimeline } from './views';

const CAMPAIGN_KEY = 'routemon.campaign';

interface Boot {
  me: api.MeResponse;
  now: string;
  campaigns: Campaign[];
}

export function App() {
  const route = useRoute();
  const [themeName, setThemeName] = useState<ThemeName>(preferredTheme);
  const [boot, setBoot] = useState<{ status: 'loading' | 'ok' | 'error'; data?: Boot; error?: Error }>({ status: 'loading' });
  const [regions, setRegions] = useState<{ campaignId: string; regions: Region[] } | null>(null);
  const [bootTick, setBootTick] = useState(0);
  const mesh = useMemo(() => createMeshCache(), []);
  const asnDirectory = useMemo(() => createAsnDirectory((campaignId, asns) => call('listAsns', { query: { campaignId, asns: asns.join(',') } }).then((r) => r.items)), []);

  useEffect(() => applyTheme(themeName), [themeName]);

  useEffect(() => {
    let live = true;
    setBoot({ status: 'loading' });
    Promise.all([call('getMe'), call('getHealth'), call('listCampaigns')]).then(
      ([me, health, campaigns]) => live && setBoot({ status: 'ok', data: { me, now: health.at, campaigns: campaigns.items } }),
      (error: Error) => live && setBoot({ status: 'error', error }),
    );
    return () => {
      live = false;
    };
  }, [bootTick]);

  const campaigns = boot.data?.campaigns ?? [];
  const wanted = route.query.campaign ?? localStorage.getItem(CAMPAIGN_KEY) ?? undefined;
  const campaign = campaigns.find((c) => c.id === wanted) ?? campaigns[0];
  const announcements = useAnnouncements(campaign?.id);

  useEffect(() => {
    if (!campaign) return;
    localStorage.setItem(CAMPAIGN_KEY, campaign.id);
    if (regions?.campaignId === campaign.id) return;
    let live = true;
    call('getCampaign', { path: { campaignId: campaign.id } }).then(
      (d) => live && setRegions({ campaignId: campaign.id, regions: d.regions }),
      () => live && setRegions({ campaignId: campaign.id, regions: [] }),
    );
    return () => {
      live = false;
    };
  }, [campaign?.id]);

  const now = boot.data?.now ?? toIso(Date.now());
  const range = useMemo(() => {
    const to = route.query.to ?? now;
    const from = route.query.from ?? toIso(Date.parse(to) - 24 * HOUR);
    return { from, to };
  }, [route.query.from, route.query.to, now]);

  const globalQuery = useCallback(
    (extra: Query = {}): Query => ({ campaign: campaign?.id, from: route.query.from, to: route.query.to, ...extra }),
    [campaign?.id, route.query.from, route.query.to],
  );

  const setTheme = useCallback((name: ThemeName) => {
    storeTheme(name);
    setThemeName(name);
  }, []);

  if (boot.status !== 'ok' || !boot.data) {
    return (
      <main id="main" class="boot">
        {boot.status === 'error' ? (
          <ViewState kind="error" title="The route monitor could not start" error={boot.error} onRetry={() => setBootTick((t) => t + 1)} />
        ) : (
          <ViewState kind="loading" title="Loading the route monitor…" />
        )}
      </main>
    );
  }
  if (!campaign) {
    return (
      <main id="main" class="boot">
        <ViewState kind="empty" title="No campaigns yet">
          <p>Campaigns are created from seed data. Nothing has been seeded in this environment.</p>
        </ViewState>
      </main>
    );
  }

  const isAdmin = boot.data.me.role === 'admin';
  const state: AppState = {
    route,
    me: boot.data.me,
    isAdmin,
    now,
    campaigns,
    campaign,
    regions: regions?.campaignId === campaign.id ? regions.regions : [],
    regionsLoaded: regions?.campaignId === campaign.id,
    range,
    theme: THEMES[themeName],
    themeName,
    setTheme,
    link: (path, extra) => href(path, globalQuery(extra)),
    go: (path, extra, options) => navigate(path, globalQuery(extra), options),
    setRange: (r) => navigate(route.path, { ...route.query, from: r.from, to: r.to }),
    mesh,
    asnDirectory,
    announcements,
  };

  const section = route.segments[0] ?? 'mesh';
  const nav: { id: string; label: string; path: string }[] = [
    { id: 'mesh', label: 'Mesh', path: '/mesh' },
    { id: 'timeline', label: 'Region timeline', path: '/timeline' },
    { id: 'announcements', label: 'ASN announcements', path: '/announcements' },
    { id: 'drill', label: 'Hop drill-down', path: '/drill' },
    { id: 'incidents', label: 'Incidents', path: '/incidents' },
    { id: 'report', label: 'Report', path: '/report' },
    ...(isAdmin ? [{ id: 'admin', label: 'Admin', path: '/admin' }] : []),
  ];
  const Ask = slots.askTheData;

  return (
    <AppContext.Provider value={state}>
      <a class="skip-link" href="#main" onClick={(e) => (e.preventDefault(), document.getElementById('main')?.focus())}>
        Skip to content
      </a>
      <header class="shell-header">
        <div class="shell-brand">
          <span class="brand-mark" aria-hidden="true">
            {'\u25d2'}
          </span>
          <span>Route monitor</span>
        </div>
        <nav aria-label="Views" class="shell-nav">
          <ul>
            {nav.map((n) => (
              <li key={n.id}>
                <a href={state.link(n.path)} aria-current={section === n.id ? 'page' : undefined}>
                  {n.label}
                  {n.id === 'announcements' && <AnnouncementFlag />}
                </a>
              </li>
            ))}
          </ul>
        </nav>
        <div class="shell-controls">
          <label class="field-inline">
            <span>Campaign</span>
            <select value={campaign.id} onChange={(e) => navigate(route.path, { ...route.query, campaign: (e.target as HTMLSelectElement).value })}>
              {campaigns.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </label>
          <button type="button" class="button button-quiet" aria-pressed={themeName === 'dark'} onClick={() => setTheme(themeName === 'dark' ? 'light' : 'dark')}>
            <span aria-hidden="true">{themeName === 'dark' ? '\u263e' : '\u2600'}</span> Dark theme
          </button>
          {boot.data.me.user === 'anonymous' ? (
            <a class="button button-quiet" href={SIGN_IN_PATH}>
              Sign in
            </a>
          ) : (
            <span class="shell-user" title={`Signed in as ${boot.data.me.user}`}>
              {boot.data.me.user} <span class="role-tag">{boot.data.me.role}</span>
            </span>
          )}
        </div>
      </header>
      {section !== 'admin' && section !== 'announcements' && <TimeRangeControl />}
      <div class={`shell-body${Ask ? ' with-ask' : ''}`}>
        <main id="main" tabIndex={-1} class="shell-main">
          <Outlet section={section} />
        </main>
        {/* Reserved for the V2 ask-the-data box. Empty and hidden in V1. */}
        <aside class="ask-slot" data-slot="ask-the-data" aria-label="Ask the data" hidden={!Ask}>
          {Ask && <Ask />}
        </aside>
      </div>
    </AppContext.Provider>
  );
}

function Outlet({ section }: { section: string }) {
  const { route, isAdmin } = useApp();
  switch (section) {
    case 'mesh':
      return <LazyView load={loadMesh} props={{}} />;
    case 'timeline':
      return <LazyView load={loadTimeline} props={{}} />;
    case 'drill':
      return <LazyView load={loadDrill} props={{}} />;
    case 'announcements':
      return <LazyView load={loadAnnouncements} props={{}} />;
    case 'incidents':
      return route.segments[1] ? <LazyView load={loadIncident} props={{}} /> : <LazyView load={loadIncidents} props={{}} />;
    case 'report':
      return <LazyView load={loadReport} props={{}} />;
    case 'admin':
      return isAdmin ? (
        <LazyView load={loadAdmin} props={{}} />
      ) : (
        <ViewState kind="error" title="Admin access required">
          <p>Your role is viewer. Ask an administrator for the admin role to change targets or settings.</p>
        </ViewState>
      );
    default:
      return (
        <ViewState kind="empty" title="Page not found">
          <p>
            <a href="#/mesh">Go to the mesh overview</a>
          </p>
        </ViewState>
      );
  }
}

/** The alert flag on the announcements tab: shown while any region ASN is announced. */
function AnnouncementFlag() {
  const { announcements } = useApp();
  if (!announcements.alert || !announcements.data) return null;
  const n = announcements.data.announcingCount;
  const text = `${n} new ASN${n === 1 ? '' : 's'} announced${announcements.unseen ? ', new since you last looked' : ''}`;
  return (
    <span class={`nav-flag${announcements.unseen ? ' nav-flag-new' : ''}`} title={text} data-testid="announcement-flag">
      <span aria-hidden="true">
        {'\u2691'} {n}
      </span>
      <span class="visually-hidden">: {text}</span>
    </span>
  );
}
