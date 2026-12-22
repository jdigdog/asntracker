import type { Region, api } from '@routemon/contracts';
import { call } from '../../api/client';
import { useApp } from '../../app/context';
import { ViewState } from '../../components/ViewState';
import { useAsnNames, type AsnNames } from '../../lib/asnNames';
import { byTime, fmtDuration, fmtPct, fmtTime, minutesBetween, ms } from '../../lib/time';
import { useAsync } from '../../lib/useAsync';
import { EVENT_LABEL } from '../timeline/model';
import { InfoTip } from '../../components/InfoTip';
import { regionLabel } from '../../lib/regions';
import { Fragment } from 'preact';
import { ReportDraftPanel } from './ReportDraftPanel';

/** Regions grouped into waves by the UTC date their window starts. */
export function wavesOf(regions: Region[]): { id: string; regions: Region[] }[] {
  const by = new Map<string, Region[]>();
  for (const r of [...regions].sort((a, b) => byTime(a.windowStart, b.windowStart) || a.name.localeCompare(b.name))) {
    const id = r.windowStart.slice(0, 10);
    by.set(id, [...(by.get(id) ?? []), r]);
  }
  return [...by].map(([id, rs]) => ({ id, regions: rs }));
}

/** Post-window report per wave: flip and full-visibility time per prefix, impacted sources. */
export function ReportView() {
  const { regions, regionsLoaded, route, go, now, link } = useApp();
  const waves = wavesOf(regions);
  const started = waves.filter((w) => ms(w.regions[0]!.windowStart) <= ms(now));
  const wave = waves.find((w) => w.id === route.query.wave) ?? started[started.length - 1] ?? waves[0];
  const reports = useAsync(
    (signal) => (wave ? Promise.all(wave.regions.map((r) => call('getRegionReport', { path: { regionId: r.id }, signal }))) : Promise.resolve([])),
    [wave?.id, regions.length],
  );
  const names = useAsnNames(wave?.regions.map((r) => r.asn) ?? []);

  if (!regionsLoaded) return <ViewState kind="loading" title="Loading regions…" />;
  if (!wave) return <ViewState kind="empty" title="No windows in this campaign" />;
  const future = ms(wave.regions[0]!.windowStart) > ms(now);

  return (
    <div class="view view-report">
      <div class="view-head">
        <h1>Post-window report: wave of {wave.id}</h1>
        <div class="no-print button-row">
          <label class="field-inline">
            <span>Wave</span>
            <select value={wave.id} onChange={(e) => go('/report', { wave: (e.target as HTMLSelectElement).value })}>
              {waves.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.id} ({w.regions.map(regionLabel).join(', ')})
                </option>
              ))}
            </select>
          </label>
          <button type="button" class="button" onClick={() => window.print()}>
            Print
          </button>
        </div>
        <p class="muted">
          Generated {fmtTime(now)}. Times are UTC. Flip time is the first poll with the region ASN in an AS_PATH; full visibility is the first poll where every
          observing peer sees the region ASN as origin.
        </p>
      </div>
      {future && (
        <ViewState kind="learning" title="This wave has not started">
          <p>The window opens {fmtTime(wave.regions[0]!.windowStart)}. Baselines are being collected until then.</p>
        </ViewState>
      )}
      {reports.status === 'error' && <ViewState kind="error" error={reports.error} onRetry={reports.reload} />}
      {reports.status === 'loading' && <ViewState kind="loading" title="Loading the report…" />}
      {reports.status === 'ok' && (
        <>
          <WaveSummary reports={reports.data} />
          {reports.data.map((rep) => {
            const region = wave.regions.find((r) => r.id === rep.regionId)!;
            return (
              <Fragment key={rep.regionId}>
                <RegionReport region={region} report={rep} timelineHref={link('/timeline', { region: region.id, from: rep.window.start, to: rep.window.end })} names={names} />
                <ReportDraftPanel region={region} />
              </Fragment>
            );
          })}
        </>
      )}
    </div>
  );
}

function WaveSummary({ reports }: { reports: api.ReportResponse[] }) {
  const prefixes = reports.flatMap((r) => r.prefixes);
  const flipped = prefixes.filter((p) => p.flipAt).length;
  const ttv = prefixes.map((p) => minutesBetween(p.flipAt, p.fullVisibilityAt)).filter((x): x is number => x !== null);
  const sources = new Set(reports.flatMap((r) => r.impactedSources.map((s) => s.sourceId)));
  const complete = reports.every((r) => r.complete);
  return (
    <section class="card" aria-labelledby="wave-summary">
      <h2 id="wave-summary">Summary</h2>
      <dl class="facts facts-inline">
        <div>
          <dt>Status</dt>
          <dd>
            {complete ? '\u2713 Final' : '\u23f3 Provisional'}
            {!complete && <InfoTip text="Windows or settle periods are still running, so figures can change." label="provisional status" />}
          </dd>
        </div>
        <div>
          <dt>Prefixes flipped</dt>
          <dd>
            {flipped} of {prefixes.length}
          </dd>
        </div>
        <div>
          <dt>
            Slowest time to full visibility
            <InfoTip term="timeToFullVisibility" label="time to full visibility" />
          </dt>
          <dd>{ttv.length ? fmtDuration(Math.max(...ttv)) : '\u2014'}</dd>
        </div>
        <div>
          <dt>Sources impacted</dt>
          <dd>{sources.size}</dd>
        </div>
        <div>
          <dt>Incidents</dt>
          <dd>{reports.reduce((n, r) => n + r.incidents.length, 0)}</dd>
        </div>
      </dl>
    </section>
  );
}

function RegionReport({ region, report, timelineHref, names }: { region: Region; report: api.ReportResponse; timelineHref: string; names: AsnNames }) {
  const { link } = useApp();
  return (
    <section class="card report-region" aria-labelledby={`rep-${region.id}`}>
      <h2 id={`rep-${region.id}`}>
        {regionLabel(region)}
        {' \u00b7 '}
        {names.label(region.asn)}{' '}
        <span class="tag">{report.complete ? '\u2713 final' : '\u23f3 provisional'}</span>
      </h2>
      <p class="muted">
        Window {fmtTime(report.window.start)} to {fmtTime(report.window.end)}.{' '}
        <a class="no-print" href={timelineHref}>
          Open timeline
        </a>
      </p>
      <table class="data-table">
        <caption>Prefixes</caption>
        <thead>
          <tr>
            <th scope="col">Prefix</th>
            <th scope="col">Flip time</th>
            <th scope="col">Full visibility</th>
            <th scope="col">Time to full visibility</th>
          </tr>
        </thead>
        <tbody>
          {report.prefixes.length === 0 && (
            <tr>
              <td colSpan={4}>No watched prefixes for this region.</td>
            </tr>
          )}
          {report.prefixes.map((p) => (
            <tr key={p.prefix}>
              <td>{p.prefix}</td>
              <td>{p.flipAt ? fmtTime(p.flipAt) : 'not yet seen'}</td>
              <td>{p.fullVisibilityAt ? fmtTime(p.fullVisibilityAt) : 'not reached'}</td>
              <td>{fmtDuration(minutesBetween(p.flipAt, p.fullVisibilityAt))}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <table class="data-table">
        <caption>Impacted sources</caption>
        <thead>
          <tr>
            <th scope="col">Source</th>
            <th scope="col">Events</th>
            <th scope="col">Peak loss</th>
            <th scope="col">Duration</th>
          </tr>
        </thead>
        <tbody>
          {report.impactedSources.length === 0 && (
            <tr>
              <td colSpan={4}>No source saw an event.</td>
            </tr>
          )}
          {report.impactedSources.map((s) => (
            <tr key={s.sourceId}>
              <td>{s.metro}</td>
              <td>{s.eventTypes.map((t) => EVENT_LABEL[t]).join(', ')}</td>
              <td>{fmtPct(s.peakLossPct)}</td>
              <td>{fmtDuration(s.durationMinutes)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <h3>Incidents ({report.incidents.length})</h3>
      {report.incidents.length === 0 ? (
        <p class="muted">None.</p>
      ) : (
        <ul class="report-incidents">
          {report.incidents.map((i) => (
            <li key={i.id}>
              <a href={link(`/incidents/${encodeURIComponent(i.id)}`)}>{fmtTime(i.openedAt)}</a> · {i.status} · {fmtDuration(i.summary?.durationMinutes)}
              {i.narrative && <p class="narrative">{i.narrative}</p>}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
