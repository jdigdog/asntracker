import type { Incident } from '@routemon/contracts';
import { useEffect, useState } from 'preact/hooks';
import { call } from '../../api/client';
import { PARAM_ENUMS } from '../../api/generated';
import { useApp } from '../../app/context';
import { ViewState } from '../../components/ViewState';
import { fmtDuration, fmtPct, fmtTime, ms, toIso } from '../../lib/time';
import { EVENT_LABEL } from '../timeline/model';
import { incidentHeadline } from './headline';
import { InfoTip } from '../../components/InfoTip';
import { regionLabel } from '../../lib/regions';

const PAGE = 25;

/** Incidents for the campaign, newest first, with narrative when present and facts always. */
export function IncidentList() {
  const { campaign, regions, route, go, now } = useApp();
  const q = route.query;
  const [items, setItems] = useState<Incident[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [status, setStatus] = useState<'loading' | 'ok' | 'error'>('loading');
  const [error, setError] = useState<Error | undefined>();
  const [tick, setTick] = useState(0);

  const load = (after: string | null, signal?: AbortSignal) =>
    call('listIncidents', {
      query: {
        campaignId: campaign.id,
        ...(q.region ? { regionId: q.region } : {}),
        ...(q.status === 'open' || q.status === 'closed' ? { status: q.status } : {}),
        ...(after ? { cursor: after } : {}),
        limit: PAGE,
      },
      signal,
    });

  useEffect(() => {
    const ctrl = new AbortController();
    setStatus('loading');
    setItems([]);
    load(null, ctrl.signal).then(
      (p) => {
        setItems(p.items);
        setCursor(p.nextCursor);
        setStatus('ok');
      },
      (e: Error) => {
        if (e.name === 'AbortError') return;
        setError(e);
        setStatus('error');
      },
    );
    return () => ctrl.abort();
  }, [campaign.id, q.region, q.status, tick]);

  const more = async () => {
    if (!cursor) return;
    try {
      const p = await load(cursor);
      setItems((x) => [...x, ...p.items]);
      setCursor(p.nextCursor);
    } catch (e) {
      setError(e as Error);
      setStatus('error');
    }
  };

  const regionName = new Map(regions.map((r) => [r.id, regionLabel(r)]));
  const firstWindow = regions.length ? Math.min(...regions.map((r) => ms(r.windowStart))) : null;
  const beforeWindows = firstWindow !== null && ms(now) < firstWindow;

  return (
    <div class="view view-incidents">
      <div class="view-head">
        <h1>Incidents</h1>
        <form class="filters" onSubmit={(e) => e.preventDefault()}>
          <label class="field-inline">
            <span>Region</span>
            <select value={q.region ?? ''} onChange={(e) => go('/incidents', { region: (e.target as HTMLSelectElement).value || undefined, status: q.status })}>
              <option value="">All regions</option>
              {regions.map((r) => (
                <option key={r.id} value={r.id}>
                  {regionLabel(r)}
                </option>
              ))}
            </select>
          </label>
          <label class="field-inline">
            <span>Status</span>
            <select value={q.status ?? ''} onChange={(e) => go('/incidents', { region: q.region, status: (e.target as HTMLSelectElement).value || undefined })}>
              <option value="">Any</option>
              {PARAM_ENUMS.listIncidents.status.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
          </label>
        </form>
      </div>
      {status === 'error' && <ViewState kind="error" error={error} onRetry={() => setTick((t) => t + 1)} />}
      {status === 'loading' && <ViewState kind="loading" title="Loading incidents…" />}
      {status === 'ok' && items.length === 0 &&
        (beforeWindows ? (
          <ViewState kind="learning" title="Baselines are being learned">
            <p>The first window opens {fmtTime(toIso(firstWindow!))}. Incidents appear here once events are detected.</p>
          </ViewState>
        ) : (
          <ViewState kind="empty" title="No incidents">
            <p>No incidents match these filters.</p>
          </ViewState>
        ))}
      {items.length > 0 && (
        <ol class="incident-list" aria-label="Incidents, newest first">
          {items.map((i) => (
            <li key={i.id}>
              <IncidentCard incident={i} regionName={regionName.get(i.regionId) ?? i.regionId} />
            </li>
          ))}
        </ol>
      )}
      {cursor && status === 'ok' && (
        <button type="button" class="button" onClick={() => void more()}>
          Load older incidents
        </button>
      )}
    </div>
  );
}

function IncidentCard({ incident: i, regionName }: { incident: Incident; regionName: string }) {
  const { link } = useApp();
  const s = i.summary;
  const counts = Object.entries(s?.eventCounts ?? {}) as [keyof typeof EVENT_LABEL, number][];
  return (
    <article class={`card incident-card${s?.impactObserved ? ' impact' : ''}`} aria-labelledby={`inc-${i.id}`}>
      <h2 id={`inc-${i.id}`}>
        <a href={link(`/incidents/${encodeURIComponent(i.id)}`)}>
          {regionName}: {incidentHeadline(i)}
        </a>{' '}
        <span class={`tag tag-${i.status}`}>{i.status === 'open' ? '\u25cf open' : '\u2713 closed'}</span>
        {s && <span class={`tag ${s.impactObserved ? 'tag-impact' : ''}`}>{s.impactObserved ? '! impact observed' : 'no impact observed'}</span>}
        <span class="incident-when">Opened {fmtTime(i.openedAt)}</span>
      </h2>
      {i.narrative && <p class="narrative">{i.narrative}</p>}
      {s ? (
        <dl class="facts facts-inline">
          <div>
            <dt>Duration</dt>
            <dd>{fmtDuration(s.durationMinutes)}</dd>
          </div>
          <div>
            <dt>Sources affected</dt>
            <dd>{s.sourcesAffected.length}</dd>
          </div>
          <div>
            <dt>
              Peak loss
              <InfoTip term="peakLoss" label="peak loss" />
            </dt>
            <dd>{fmtPct(s.peakLossPct)}</dd>
          </div>
          <div>
            <dt>Events</dt>
            <dd>{counts.map(([k, n]) => `${EVENT_LABEL[k]} ${n}`).join(', ') || 'none'}</dd>
          </div>
        </dl>
      ) : (
        <p class="muted">Open since {fmtTime(i.openedAt)}; the summary is written when the incident closes.</p>
      )}
    </article>
  );
}
