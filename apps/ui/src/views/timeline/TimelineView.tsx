import type { Event, Path, Source, Target, api } from '@routemon/contracts';
import { useEffect, useMemo } from 'preact/hooks';
import { InfoTip } from '../../components/InfoTip';
import { call } from '../../api/client';
import { useApp } from '../../app/context';
import { Chart } from '../../components/Chart';
import { ViewState } from '../../components/ViewState';
import { asLabel, asPathOf, describePaths } from '../../lib/paths';
import { useAsnNames, type AsnNames } from '../../lib/asnNames';
import { chooseResolution } from '../../lib/resolution';
import { byTime, fmtClock, fmtPct, fmtTime, HOUR, MINUTE, ms, toIso } from '../../lib/time';
import { useAsync } from '../../lib/useAsync';
import { buildModel, EVENT_LABEL, EVENT_MARK, previousDifferentPath, type Lane, type TimelineModel } from './model';
import { timelineHeight, timelineOption } from './options';
import { regionLabel, regionShortCode } from '../../lib/regions';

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

  // With no explicit range, open on the region's window (plus an hour either side, and the
  // mesh instant if one was passed) once it has started, instead of a 24 h span where the
  // two-hour window is a sliver at one edge. The range goes into the URL like any other range,
  // so it is shareable and the other views keep it until a preset or zoom changes it.
  useEffect(() => {
    if (!region || q.from || q.to) return;
    const n = ms(now);
    const ws = ms(region.windowStart);
    if (ws > n) return;
    const at = q.at ? ms(q.at) : NaN;
    let from = Math.min(ws - HOUR, Number.isNaN(at) ? Infinity : at - HOUR);
    let to = Math.min(n, Math.max(ms(region.windowEnd) + HOUR, Number.isNaN(at) ? -Infinity : at + 15 * MINUTE));
    // An instant far from the window would make the span huge (and the API refuses ranges over
    // its limit): centre on the instant alone then.
    if (!Number.isNaN(at) && to - from > MAX_DEFAULT_SPAN) {
      from = at - HOUR;
      to = Math.min(n, at + HOUR);
    }
    go('/timeline', { ...q, from: toIso(from), to: toIso(to) }, { replace: true });
  }, [region?.id, q.from, q.to]);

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
                {regionLabel(r)}
              </option>
            ))}
          </select>
        </label>
        <p class="muted">
          {regionShortCode(region.awsRegion)} moves to {asLabel(region.asn)} in the window <InfoTip term="window" label="window" /> {fmtTime(region.windowStart)} to{' '}
          {fmtTime(region.windowEnd)}. Showing {fmtTime(range.from)} to {fmtTime(range.to)} at {resolution} resolution
          <InfoTip term="resolution" label="resolution" />. Hover the chart for values at any minute. To zoom, pinch, hold Ctrl and scroll, or drag the slider under it.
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
          regionAsn={region.asn}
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

/** At most this many distinct paths are looked up for their networks. */
const MAX_PATH_LOOKUPS = 8;
/** Widest window-centred default range before it falls back to the mesh instant alone. */
const MAX_DEFAULT_SPAN = 24 * HOUR;
/**
 * Hop paths by AS path hash. A hash names one AS path, so its ASNs never change: zooming or
 * switching lanes reuses what was already fetched. Failed or unenriched lookups are not cached.
 */
const pathCache = new Map<string, Path>();

/**
 * One hop path per distinct AS path. The timeline only carries a hash per sample, so one sample
 * per hash is fetched and its hops give the ASNs (and enriched names). `ready` once settled.
 */
function usePaths(model: TimelineModel): { paths: (readonly [string, Path | null])[]; ready: boolean } {
  const first = useMemo(() => {
    const m = new Map<string, number>();
    for (const lane of model.lanes) for (const p of lane.points) if (p.status === 'ok' && p.asHash && p.pathId !== null && !m.has(p.asHash)) m.set(p.asHash, p.sampleId);
    return [...m].slice(0, MAX_PATH_LOOKUPS);
  }, [model]);
  const key = first.map(([h]) => h).join(',');
  const paths = useAsync(
    (signal) =>
      Promise.all(
        first.map(([hash, sampleId]) => {
          const hit = pathCache.get(hash);
          if (hit) return Promise.resolve([hash, hit] as const);
          return call('getSamplePath', { path: { sampleId }, signal }).then(
            (r) => {
              // Only enriched paths are final; one still waiting for ASN names is fetched again.
              if (r.path?.enrichedAt) pathCache.set(hash, r.path);
              return [hash, r.path] as const;
            },
            () => [hash, null] as const,
          );
        }),
      ),
    [key],
  );
  return { paths: paths.data ?? [], ready: paths.status !== 'loading' };
}

function TimelineBody({
  model,
  data,
  regionAsn,
  loading,
  onZoom,
}: {
  model: TimelineModel;
  data: api.TimelineResponse;
  regionAsn: number;
  loading: boolean;
  onZoom: (z: { start: number; end: number }) => void;
}) {
  const { theme, link, go, campaign } = useApp();
  const { paths, ready } = usePaths(model);
  // Origins, the region ASN and every network on the lanes' paths, named in one directory call
  // once the paths are in.
  const asns = useMemo(() => [regionAsn, ...model.originAsns, ...paths.flatMap(([, p]) => asPathOf(p?.hops ?? []))], [regionAsn, model.originAsns, paths]);
  const names = useAsnNames(asns, ready);
  // Each path named by the networks that set it apart from the others ("via <ASN> <name>").
  const pathText = useMemo(() => describePaths(paths, (a) => names.name(a)), [paths, names]);
  const option = useMemo(
    () => timelineOption(data, model, theme, { pathText, regionAsn, names, excludedAsns: campaign.excludedSourceAsns }),
    [data, model, theme, pathText, regionAsn, names, campaign.excludedSourceAsns],
  );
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
      <PathLegend model={model} pathText={pathText} />
      <Chart option={option} height={timelineHeight(model.lanes.length)} label="Region timeline chart" onClick={onClick} onZoom={onZoom} pageWheel />
      <EventsTable events={data.events} model={model} />
      <section aria-labelledby="lanes-heading">
        <h2 id="lanes-heading">Lanes as text</h2>
        <BgpSummary model={model} data={data} regionAsn={regionAsn} names={names} />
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
                        {s.balanced ? (
                          <>
                            {' '}
                            <span class="tag">load-balanced</span>
                            <InfoTip term="loadBalanced" label="load-balanced" />
                          </>
                        ) : (
                          pathText(s.asHash) && <span class="muted"> {pathText(s.asHash)}</span>
                        )}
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

function PathLegend({ model, pathText }: { model: TimelineModel; pathText: (hash: string | null) => string }) {
  if (model.labels.size === 0) return null;
  const balanced = model.lanes.some((l) => l.segments.some((s) => s.balanced));
  return (
    <>
      <ul class="path-legend" aria-label="Distinct paths">
        {[...model.labels].map(([hash, l]) => (
          <li key={hash} title={`AS path hash ${hash}`}>
            <PathSwatch index={l.index} /> <strong>{l.label}</strong> {pathText(hash) && <span>{pathText(hash)}</span>}
          </li>
        ))}
      </ul>
      <p class="muted small">
        Paths <InfoTip term="path" label="paths" /> are coloured bands. Red bars: loss %. Black line: RTT. Shapes mark events. Dotted areas: no data.
        {balanced && (
          <>
            {' '}
            Dashed bands are load-balanced <InfoTip term="loadBalanced" label="load-balanced" />: the probe alternated between two paths.
          </>
        )}{' '}
        Top panels: origin share of peers <InfoTip term="peerShare" label="origin share" />, updates <InfoTip term="updates" label="updates" /> and collectors{' '}
        <InfoTip term="collectors" label="collectors" />.
      </p>
    </>
  );
}

function BgpSummary({ model, data, regionAsn, names }: { model: TimelineModel; data: api.TimelineResponse; regionAsn: number; names: AsnNames }) {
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
              <td>{c.origins.map((o) => `${names.label(o.asn)}${o.asn === regionAsn ? ' (region ASN)' : ''} ${Math.round(o.peerShare * 100)}%`).join(', ') || 'none'}</td>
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
