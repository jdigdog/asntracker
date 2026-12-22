import { call } from '../../api/client';
import { useApp } from '../../app/context';
import { ViewState } from '../../components/ViewState';
import { useAsnNames, type AsnNames } from '../../lib/asnNames';
import { byTime, fmtDuration, fmtPct, fmtTime, MINUTE, toIso } from '../../lib/time';
import { useAsync } from '../../lib/useAsync';
import { EVENT_LABEL } from '../timeline/model';
import { incidentHeadline } from './headline';
import { InfoTip } from '../../components/InfoTip';
import { regionLabel } from '../../lib/regions';

const share = (v: number | null) => (v === null ? '\u2014' : `${Math.round(v * 100)}%`);

/** One incident: narrative when present, structured facts always, events linking to drill-down. */
export function IncidentDetail() {
  const { route, link, regions } = useApp();
  const id = route.segments[1]!;
  const r = useAsync((signal) => call('getIncident', { path: { incidentId: id }, signal }), [id]);
  const sum = r.data?.incident.summary;
  const names = useAsnNames(sum ? [...sum.originsBefore, ...sum.originsAfter, sum.region.asn] : [], !!r.data);

  if (r.status === 'error') return <ViewState kind="error" error={r.error} onRetry={r.reload} />;
  if (!r.data) return <ViewState kind="loading" title="Loading the incident…" />;
  const { incident: i, events } = r.data;
  const s = i.summary;
  const region = regions.find((x) => x.id === i.regionId);
  const sorted = [...events].sort((a, b) => byTime(a.occurredAt, b.occurredAt));
  const end = i.closedAt ?? s?.closedAt ?? i.openedAt;
  const prefix = s?.prefixes[0];

  return (
    <div class="view view-incident">
      <p>
        <a href={link('/incidents')}>{'\u2190'} All incidents</a>
      </p>
      <div class="view-head">
        <h1>
          {region ? regionLabel(region) : (s?.region.name ?? i.regionId)}: {incidentHeadline(i)}
          <span class="incident-when">Opened {fmtTime(i.openedAt)}</span>
        </h1>
        <p>
          <span class={`tag tag-${i.status}`}>{i.status === 'open' ? '\u25cf open' : '\u2713 closed'}</span>{' '}
          <a href={link('/timeline', { region: i.regionId, from: toIso(Date.parse(i.openedAt) - 30 * MINUTE), to: toIso(Date.parse(end) + 30 * MINUTE) })}>
            Show in region timeline
          </a>
        </p>
      </div>

      <section aria-labelledby="narrative-h" class="card">
        <h2 id="narrative-h">Narrative</h2>
        {i.narrative ? (
          <>
            <p class="narrative">{i.narrative}</p>
            <p class="muted small">
              Written by {i.narrativeModel ?? 'the narrator'} from the facts below ({i.narrativeStatus}). The facts are authoritative.
            </p>
          </>
        ) : (
          <p class="muted">{i.narrativeStatus === 'failed' ? 'Narration failed; the facts below are complete.' : 'No narrative yet. The facts below are complete.'}</p>
        )}
      </section>

      <section aria-labelledby="facts-h" class="card">
        <h2 id="facts-h">Facts</h2>
        {!s ? (
          <ViewState kind="learning" title="Incident still open">
            <p>The structured summary is written when the incident closes. Events so far are listed below.</p>
          </ViewState>
        ) : (
          <>
          <dl class="kpis" aria-label="Key figures">
            <div class="kpi">
              <dt>Duration</dt>
              <dd>{fmtDuration(s.durationMinutes)}</dd>
            </div>
            <div class="kpi">
              <dt>
                Peak loss
                <InfoTip term="peakLoss" label="peak loss" />
              </dt>
              <dd>{fmtPct(s.peakLossPct)}</dd>
            </div>
            <div class="kpi">
              <dt>Sources affected</dt>
              <dd>{s.sourcesAffected.length}</dd>
            </div>
            <div class="kpi">
              <dt>Events</dt>
              <dd>{sorted.length}</dd>
            </div>
          </dl>
          <dl class="facts">
            <div>
              <dt>Origin</dt>
              <dd class="origin-flip">
                <span>{s.originsBefore.map((a) => asnWithRole(names, a, s.region.asn)).join(', ') || 'none'}</span>
                <span aria-hidden="true">{'\u2192'}</span>
                <span class="visually-hidden">became</span>
                <span>{s.originsAfter.map((a) => asnWithRole(names, a, s.region.asn)).join(', ') || 'none'}</span>
                <InfoTip term="origin" label="origin" />
              </dd>
            </div>
            <div>
              <dt>Opened</dt>
              <dd>{fmtTime(s.openedAt)}</dd>
            </div>
            <div>
              <dt>Closed</dt>
              <dd>{fmtTime(s.closedAt)}</dd>
            </div>
            <div>
              <dt>
                Region ASN
                <InfoTip term="regionAsn" label="region ASN" />
              </dt>
              <dd>{names.label(s.region.asn)}</dd>
            </div>
            <div>
              <dt>
                Window
                <InfoTip term="window" label="window" />
              </dt>
              <dd>{s.window ? `${fmtTime(s.window.start)} to ${fmtTime(s.window.end)}` : 'outside any window'}</dd>
            </div>
            <div>
              <dt>Prefixes</dt>
              <dd>{s.prefixes.join(', ') || 'none'}</dd>
            </div>
            <div>
              <dt>
                Region ASN first seen
                <InfoTip term="firstSeen" label="region ASN first seen" />
              </dt>
              <dd>{fmtTime(s.campaignAsnFirstSeenAt)}</dd>
            </div>
            <div>
              <dt>
                Peers seeing region ASN as origin
                <InfoTip term="peerShare" label="peer share" />
              </dt>
              <dd>
                <ShareBar v={s.visibility.peerShareBefore} /> {share(s.visibility.peerShareBefore)} before
                <br />
                <ShareBar v={s.visibility.peerShareAfter} /> {share(s.visibility.peerShareAfter)} after
              </dd>
            </div>
            <div>
              <dt>
                Impact
                <InfoTip term="impact" label="impact" />
              </dt>
              <dd>{s.impactObserved ? 'Observed (loss, latency or unreachable)' : 'None observed'}</dd>
            </div>
          </dl>
          </>
        )}
        {s && s.sourcesAffected.length > 0 && (
          <table class="data-table">
            <caption>Sources affected</caption>
            <thead>
              <tr>
                <th scope="col">Source</th>
                <th scope="col">Events</th>
                <th scope="col">Peak loss</th>
                <th scope="col">Duration</th>
              </tr>
            </thead>
            <tbody>
              {s.sourcesAffected.map((a) => (
                <tr key={a.sourceId}>
                  <td>{a.metro}</td>
                  <td>{a.eventTypes.map((t) => EVENT_LABEL[t]).join(', ')}</td>
                  <td>{fmtPct(a.peakLossPct)}</td>
                  <td>{fmtDuration(a.durationMinutes)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <section aria-labelledby="events-h">
        <h2 id="events-h">Events ({sorted.length})</h2>
        {sorted.length === 0 ? (
          <p class="muted">No events recorded.</p>
        ) : (
          <table class="data-table">
            <thead>
              <tr>
                <th scope="col">Time</th>
                <th scope="col">Event</th>
                <th scope="col">Severity</th>
                <th scope="col">Source</th>
                <th scope="col">Drill down</th>
              </tr>
            </thead>
            <tbody>
              {sorted.map((e) => (
                <tr key={e.id}>
                  <td>{fmtTime(e.occurredAt)}</td>
                  <td>
                    {EVENT_LABEL[e.type]}
                    {e.id === i.anchorEventId && <span class="tag">anchor</span>}
                  </td>
                  <td>
                    <span class={`severity severity-${e.severity}`}>{e.severity}</span>
                  </td>
                  <td>{e.sourceId ? (s?.sourcesAffected.find((a) => a.sourceId === e.sourceId)?.metro ?? e.sourceId) : (e.prefix ?? 'BGP')}</td>
                  <td>
                    <a href={link('/drill', { event: e.id, prefix: e.prefix ?? prefix })}>{e.sourceId ? 'Hop paths' : 'AS paths'}</a>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </div>
  );
}

/** "AS<n> name (role)": the incident's own region ASN, or the campaign role the directory gives. */
function asnWithRole(names: AsnNames, asn: number, regionAsn: number): string {
  const role = names.role(asn);
  const tag = asn === regionAsn ? 'region ASN' : role === 'excluded_source' ? 'excluded network' : role === 'region' ? 'another region’s ASN' : null;
  return tag ? `${names.label(asn)} (${tag})` : names.label(asn);
}

function ShareBar({ v }: { v: number | null }) {
  if (v === null) return null;
  return <span class="share-bar" aria-hidden="true" style={{ '--share': `${Math.round(v * 100)}%` }} />;
}
