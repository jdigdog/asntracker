import type { Event, Source, Target, api } from '@routemon/contracts';
import { useMemo } from 'preact/hooks';
import { call } from '../../api/client';
import { useApp } from '../../app/context';
import { Chart } from '../../components/Chart';
import { ViewState } from '../../components/ViewState';
import { asLabel } from '../../lib/paths';
import { chooseResolution } from '../../lib/resolution';
import { byTime, fmtClock, fmtPct, fmtTime, toIso } from '../../lib/time';
import { useAsync } from '../../lib/useAsync';
import { buildModel, EVENT_LABEL, EVENT_MARK, previousDifferentPath, type Lane, type TimelineModel } from './model';
import { timelineHeight, timelineOption } from './options';

/** BGP lane on top, one lane per source below, for one region over the selected range. */
export function TimelineView() {
  const { campaign, regions, regionsLoaded, range, route, go, now, setRange, mesh } = useApp();
  const q = route.query;
  const region = regions.find((r) => r.id === q.region) ?? regions[0];
  const resolution = chooseResolution(range.from, range.to);

  // Names and states of sources and targets, from the shell's mesh cache: any mesh of the
  // campaign already read serves, so opening a cell from the mesh does not fetch it again.
  const names = useAsync((signal) => mesh.names(campaign.id, now, signal), [campaign.id, now]);
  const timeline = useAsync(
    (signal) =>
      region
        ? call('getRegionTimeline', { path: { regionId: region.id }, query: { from: range.from, to: range.to, resolution }, signal })
        : Promise.reject(new Error('no region')),
    [region?.id, range.from, range.to, resolution],
  );

  const lookup = useMemo(
    () => ({
      sources: new Map<string, Source>((names.data?.sources ?? []).map((s) => [s.id, s])),
      targets: new Map<string, Target>((names.data?.targets ?? []).map((t) => [t.id, t])),
    }),
    [names.data],
  );
  const model = useMemo(() => (timeline.data ? buildModel(timeline.data, lookup, { sourceId: q.source, targetId: q.target }) : null), [timeline.data, lookup, q.source, q.target]);

  if (!regionsLoaded) return <ViewState kind="loading" title="Loading regions…" />;
  if (!region) return <ViewState kind="empty" title="This campaign has no regions" />;

  const regionTargets = (names.data?.targets ?? []).filter((t) => t.regionId === region.id);
  const learning = regionTargets.length > 0 && regionTargets.every((t) => t.state === 'learning');

  return (
    <div class="view view-timeline">
      <div class="view-head">
        <h1>Region timeline</h1>
        <label class="field-inline">
          <span>Region</span>
          <select value={region.id} onChange={(e) => go('/timeline', { region: (e.target as HTMLSelectElement).value })}>
            {regions.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name} ({asLabel(r.asn)})
              </option>
            ))}
          </select>
        </label>
        <p class="muted">
          Window {fmtTime(region.windowStart)} to {fmtTime(region.windowEnd)}. Showing {fmtTime(range.from)} to {fmtTime(range.to)} at {resolution} resolution. Zoom
          the chart to load a narrower range in more detail.
        </p>
      </div>
      {learning && (
        <ViewState kind="learning" title="This region's targets are still learning">
          <p>Samples are collected, but no events are raised until each target has a baseline.</p>
        </ViewState>
      )}
      {timeline.status === 'error' && <ViewState kind="error" error={timeline.error} onRetry={timeline.reload} />}
      {timeline.status !== 'error' && !timeline.data && <ViewState kind="loading" title="Loading the timeline…" />}
      {timeline.data && model && (
        <TimelineBody
          model={model}
          data={timeline.data}
          loading={timeline.status === 'loading'}
          onZoom={(z) => {
            const span = Date.parse(range.to) - Date.parse(range.from);
            if (z.end - z.start < span * 0.9) setRange({ from: toIso(Math.floor(z.start / 60000) * 60000), to: toIso(Math.ceil(z.end / 60000) * 60000) });
          }}
        />
      )}
    </div>
  );
}

function TimelineBody({
  model,
  data,
  loading,
  onZoom,
}: {
  model: TimelineModel;
  data: api.TimelineResponse;
  loading: boolean;
  onZoom: (z: { start: number; end: number }) => void;
}) {
  const { theme, link, go } = useApp();
  const option = useMemo(() => timelineOption(data, model, theme), [data, model, theme]);
  const empty = model.lanes.length === 0 && data.bgpLane.states.length === 0 && data.events.length === 0;
  if (empty) {
    return (
      <ViewState kind="empty" title="No data in this range">
        <p>No samples, BGP polls or events fall between {fmtTime(data.from)} and {fmtTime(data.to)}. Try a wider range or jump to the region's window.</p>
      </ViewState>
    );
  }

  const drillForPoint = (lane: Lane, sampleId: number) => {
    const before = previousDifferentPath(lane, sampleId);
    return link('/drill', { sample: sampleId, before: before?.sampleId, prefix: model.prefixes[0] });
  };

  const onClick = (p: Record<string, unknown>) => {
    const id = String(p.seriesId ?? '');
    const raw = p.data as { value?: unknown[] } | unknown[] | undefined;
    const value = Array.isArray(raw) ? raw : raw?.value;
    if (!value) return;
    if (id.endsWith('-events') || id === 'bgp-events') return go('/drill', { event: String(value[2]), prefix: model.prefixes[0] });
    const m = /^lane-(\d+)-(loss|rtt)$/.exec(id);
    if (m && typeof value[2] === 'number') {
      const lane = model.lanes[Number(m[1])]!;
      const before = previousDifferentPath(lane, value[2]);
      go('/drill', { sample: value[2], before: before?.sampleId, prefix: model.prefixes[0] });
    }
  };

  return (
    <>
      {loading && (
        <p class="muted" role="status">
          Updating…
        </p>
      )}
      {data.truncated && <p class="notice">This range holds more data than one response carries; zoom in to see all of it.</p>}
      <SelectedPair model={model} />
      <PathLegend model={model} />
      <Chart option={option} height={timelineHeight(model.lanes.length)} label="Region timeline chart" onClick={onClick} onZoom={onZoom} />
      <EventsTable events={data.events} model={model} />
      <section aria-labelledby="lanes-heading">
        <h2 id="lanes-heading">Lanes as text</h2>
        <BgpSummary model={model} data={data} />
        {model.lanes.map((lane) => (
          <details key={lane.key} class="lane-details" open={lane.selected}>
            <summary>
              {lane.title}: {lane.segments.length} path segment{lane.segments.length === 1 ? '' : 's'}, peak loss {fmtPct(lane.maxLossPct)}, {lane.unreachable} unreachable,{' '}
              {lane.gaps.length} gap{lane.gaps.length === 1 ? '' : 's'}
            </summary>
            <table class="data-table">
              <caption class="visually-hidden">Path segments for {lane.title}</caption>
              <thead>
                <tr>
                  <th scope="col">Path</th>
                  <th scope="col">From</th>
                  <th scope="col">To</th>
                  <th scope="col">Samples</th>
                  <th scope="col">Hops</th>
                </tr>
              </thead>
              <tbody>
                {lane.segments.map((s) => {
                  const point = lane.points.find((p) => p.t === s.start);
                  return (
                    <tr key={`${s.start}-${s.label}`}>
                      <td>
                        <PathSwatch index={s.colorIndex} /> {s.label}
                      </td>
                      <td>{fmtTime(s.start)}</td>
                      <td>{fmtTime(s.end)}</td>
                      <td>{s.samples}</td>
                      <td>{point && <a href={drillForPoint(lane, point.sampleId)}>Hops at {fmtClock(s.start)}</a>}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {lane.gaps.length > 0 && (
              <ul class="gap-list">
                {lane.gaps.map((g) => (
                  <li key={g.id}>
                    No data {fmtTime(g.startedAt)} to {fmtTime(g.endedAt)} ({g.reason})
                  </li>
                ))}
              </ul>
            )}
          </details>
        ))}
      </section>
    </>
  );
}

function PathSwatch({ index }: { index: number }) {
  return <span class="swatch" aria-hidden="true" style={{ background: index >= 0 ? `var(--path-${index % 8})` : 'var(--text-muted)' }} />;
}

function SelectedPair({ model }: { model: TimelineModel }) {
  const { link } = useApp();
  const lane = model.lanes.find((l) => l.selected);
  if (!lane) return null;
  const shift = model.selectedShift;
  return (
    <section class="callout" aria-labelledby="selected-pair">
      <h2 id="selected-pair">Selected pair: {lane.title}</h2>
      {shift ? (
        <p>
          Latest path change: {EVENT_LABEL[shift.type]} at {fmtTime(shift.occurredAt)}.{' '}
          <a class="button" href={link('/drill', { event: shift.id, prefix: model.prefixes[0] })}>
            Open hop drill-down
          </a>
        </p>
      ) : (
        <p>No path change for this pair in the selected range.</p>
      )}
    </section>
  );
}

function PathLegend({ model }: { model: TimelineModel }) {
  if (model.labels.size === 0) return null;
  return (
    <ul class="path-legend" aria-label="Distinct paths">
      {[...model.labels].map(([hash, l]) => (
        <li key={hash}>
          <PathSwatch index={l.index} /> <strong>{l.label}</strong> <code title="AS path hash">{hash.slice(0, 8)}</code>
        </li>
      ))}
      <li class="muted">Bars: loss %. Line: RTT. Shapes mark events. Dotted areas: no data.</li>
    </ul>
  );
}

function BgpSummary({ model, data }: { model: TimelineModel; data: api.TimelineResponse }) {
  const ann = data.bgpLane.updateBuckets.reduce((s, b) => s + b.announcements, 0);
  const wd = data.bgpLane.updateBuckets.reduce((s, b) => s + b.withdrawals, 0);
  return (
    <details class="lane-details">
      <summary>
        BGP: {model.originChanges.length} origin state{model.originChanges.length === 1 ? '' : 's'}, {ann} announcements, {wd} withdrawals
      </summary>
      <table class="data-table">
        <caption class="visually-hidden">Origin changes</caption>
        <thead>
          <tr>
            <th scope="col">From</th>
            <th scope="col">Prefix</th>
            <th scope="col">Origins (share of peers)</th>
          </tr>
        </thead>
        <tbody>
          {model.originChanges.map((c) => (
            <tr key={`${c.prefix}-${c.at}`}>
              <td>{fmtTime(c.at)}</td>
              <td>{c.prefix}</td>
              <td>{c.origins.map((o) => `${asLabel(o.asn)} ${Math.round(o.peerShare * 100)}%`).join(', ') || 'none'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </details>
  );
}

function EventsTable({ events, model }: { events: Event[]; model: TimelineModel }) {
  const { link } = useApp();
  const laneTitle = new Map(model.lanes.map((l) => [`${l.sourceId}|${l.targetId}`, l.title]));
  const sorted = [...events].sort((a, b) => byTime(a.occurredAt, b.occurredAt));
  return (
    <section aria-labelledby="events-heading">
      <h2 id="events-heading">Events ({sorted.length})</h2>
      {sorted.length === 0 ? (
        <p class="muted">No events in this range.</p>
      ) : (
        <table class="data-table">
          <thead>
            <tr>
              <th scope="col">Time</th>
              <th scope="col">Event</th>
              <th scope="col">Severity</th>
              <th scope="col">Where</th>
              <th scope="col">Drill down</th>
            </tr>
          </thead>
          <tbody>
            {sorted.map((e) => (
              <tr key={e.id}>
                <td>{fmtTime(e.occurredAt)}</td>
                <td>
                  <span class="event-mark" aria-hidden="true">
                    {EVENT_MARK[e.type].short}
                  </span>{' '}
                  {EVENT_LABEL[e.type]}
                </td>
                <td>
                  <span class={`severity severity-${e.severity}`}>{e.severity}</span>
                </td>
                <td>{e.sourceId ? (laneTitle.get(`${e.sourceId}|${e.targetId}`) ?? e.sourceId) : (e.prefix ?? 'BGP')}</td>
                <td>
                  <a href={link('/drill', { event: e.id, prefix: e.prefix ?? model.prefixes[0] })}>{e.sourceId ? 'Hops' : 'AS paths'}</a>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
