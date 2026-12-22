import type { Event, Path, Sample, api } from '@routemon/contracts';
import { useMemo, useRef } from 'preact/hooks';
import { call } from '../../api/client';
import { useApp } from '../../app/context';
import { Chart } from '../../components/Chart';
import { ViewState } from '../../components/ViewState';
import { asPathOf, diffPaths, groupHops, type PathDiff } from '../../lib/paths';
import { asnColourer } from '../../lib/asnColours';
import { NO_ASN_NAMES, useAsnNames, type AsnNames } from '../../lib/asnNames';
import { fmtMs, fmtPct, fmtTime, MINUTE, toIso } from '../../lib/time';
import { useAsync } from '../../lib/useAsync';
import { ASN_ROLE_META, type Theme } from '../../theme/tokens';
import { EVENT_LABEL } from '../timeline/model';
import { InfoTip } from '../../components/InfoTip';
import { esc } from '../../lib/html';
import { PathGraph } from './PathGraph';

interface PathPair {
  event: Event | null;
  before: { path: Path | null; sample: Sample | null } | null;
  after: { path: Path | null; sample: Sample | null } | null;
  diff: PathDiff;
  /** When the comparison happened; the Sankey is drawn around it. */
  at: string | null;
  regionId: string | null;
}

async function loadPair(q: Record<string, string>, signal: AbortSignal): Promise<PathPair | null> {
  if (q.event) {
    const r = await call('getEventPaths', { path: { eventId: q.event }, signal });
    return {
      event: r.event,
      before: r.before || r.event.before ? { path: r.before, sample: null } : null,
      after: { path: r.after, sample: null },
      diff: diffPaths(r.before, r.after, r.diff),
      at: r.event.occurredAt,
      regionId: r.event.regionId,
    };
  }
  if (q.sample) {
    const [after, before] = await Promise.all([
      call('getSamplePath', { path: { sampleId: Number(q.sample) }, signal }),
      q.before ? call('getSamplePath', { path: { sampleId: Number(q.before) }, signal }) : Promise.resolve(null),
    ]);
    return {
      event: null,
      before: before ? { path: before.path, sample: before.sample } : null,
      after: { path: after.path, sample: after.sample },
      diff: diffPaths(before?.path ?? null, after.path),
      at: after.sample.measuredAt,
      regionId: after.sample.regionId,
    };
  }
  return null;
}

const TABS = [
  { id: 'hops', label: 'Hop paths' },
  { id: 'sankey', label: 'AS_PATH Sankey' },
] as const;
type TabId = (typeof TABS)[number]['id'];

/** Before and after hop paths grouped into AS blocks, and the AS_PATH Sankey for the prefix. */
export function DrillView() {
  const { route, go, link } = useApp();
  const q = route.query;
  const pair = useAsync((signal) => loadPair(q, signal), [q.event, q.sample, q.before]);
  const isBgpEvent = pair.data?.event && pair.data.event.sourceId === null;
  const tab: TabId = q.tab === 'sankey' || q.tab === 'hops' ? q.tab : isBgpEvent ? 'sankey' : 'hops';
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);

  if (!q.event && !q.sample) {
    return (
      <div class="view">
        <h1>Hop drill-down</h1>
        <ViewState kind="empty" title="Choose a path change to inspect">
          <p>
            Open a cell in the <a href={link('/mesh')}>mesh overview</a>, then a path change in the region timeline, or pick an event from an{' '}
            <a href={link('/incidents')}>incident</a>.
          </p>
        </ViewState>
      </div>
    );
  }

  const setTab = (id: TabId) => go('/drill', { ...q, tab: id }, { replace: true });
  const onTabKey = (e: KeyboardEvent, i: number) => {
    const next = e.key === 'ArrowRight' ? (i + 1) % TABS.length : e.key === 'ArrowLeft' ? (i - 1 + TABS.length) % TABS.length : e.key === 'Home' ? 0 : e.key === 'End' ? TABS.length - 1 : -1;
    if (next < 0) return;
    e.preventDefault();
    setTab(TABS[next]!.id);
    tabRefs.current[next]?.focus();
  };

  return (
    <div class="view view-drill">
      <div class="view-head">
        <h1>Hop drill-down</h1>
        {pair.data && <DrillHeading pair={pair.data} />}
      </div>
      <div role="tablist" aria-label="Drill-down views" class="tabs">
        {TABS.map((t, i) => (
          <button
            key={t.id}
            ref={(el) => {
              tabRefs.current[i] = el;
            }}
            type="button"
            role="tab"
            id={`tab-${t.id}`}
            aria-selected={tab === t.id}
            aria-controls={`panel-${t.id}`}
            tabIndex={tab === t.id ? 0 : -1}
            onClick={() => setTab(t.id)}
            onKeyDown={(e) => onTabKey(e, i)}
          >
            {t.label}
          </button>
        ))}
      </div>
      <div role="tabpanel" id={`panel-${tab}`} aria-labelledby={`tab-${tab}`} tabIndex={0} class="tab-panel">
        {pair.status === 'error' && <ViewState kind="error" error={pair.error} onRetry={pair.reload} />}
        {pair.status === 'loading' && !pair.data && <ViewState kind="loading" title="Loading paths…" />}
        {pair.data && tab === 'hops' && <HopsTab pair={pair.data} />}
        {pair.data && tab === 'sankey' && <SankeyTab pair={pair.data} prefix={q.prefix ?? pair.data.event?.prefix ?? null} />}
      </div>
    </div>
  );
}

function DrillHeading({ pair }: { pair: PathPair }) {
  const { link } = useApp();
  const e = pair.event;
  return (
    <p class="muted">
      {e ? (
        <>
          {EVENT_LABEL[e.type]} at {fmtTime(e.occurredAt)}, severity {e.severity}
          {e.incidentId && (
            <>
              {' '}
              · <a href={link(`/incidents/${encodeURIComponent(e.incidentId)}`)}>incident</a>
            </>
          )}
        </>
      ) : (
        <>Sample measured {fmtTime(pair.at)}</>
      )}
      {pair.regionId && pair.at && (
        <>
          {' '}
          ·{' '}
          <a
            href={link('/timeline', {
              region: pair.regionId,
              source: e?.sourceId ?? pair.after?.sample?.sourceId,
              target: e?.targetId ?? pair.after?.sample?.targetId,
              from: toIso(Date.parse(pair.at) - 60 * MINUTE),
              to: toIso(Date.parse(pair.at) + 60 * MINUTE),
            })}
          >
            region timeline
          </a>
        </>
      )}
    </p>
  );
}

function HopsTab({ pair }: { pair: PathPair }) {
  const before = pair.before?.path ?? null;
  const after = pair.after?.path ?? null;
  // Every network on either path, named in one directory call.
  const names = useAsnNames([...(before?.hops ?? []), ...(after?.hops ?? [])].map((h) => h.asn));
  if (!before && !after) {
    return (
      <ViewState kind="empty" title="No hop path for this item">
        <p>{pair.event && pair.event.sourceId === null ? 'This is a BGP event; see the AS_PATH Sankey tab.' : 'The sample has no usable result, so there is no path to show.'}</p>
      </ViewState>
    );
  }
  const unenriched = [before, after].some((p) => p && p.enrichedAt === null);
  const hopNames = new Map<number, string>();
  for (const p of [before, after]) for (const h of p?.hops ?? []) if (h.asn !== null && h.asnName) hopNames.set(h.asn, h.asnName);
  const named = (a: number) => names.label(a, hopNames.get(a));
  const asPath = (p: Path | null, mark: Set<number>, Tag: 'del' | 'ins') => {
    if (!p) return 'not available';
    const asns = asPathOf(p.hops);
    if (asns.length === 0) return 'none';
    return asns.map((a, i) => (
      <span key={i}>
        {i > 0 && ' \u2192 '}
        {mark.has(a) ? <Tag class={Tag === 'del' ? 'as-removed' : 'as-added'}>{named(a)}</Tag> : named(a)}
      </span>
    ));
  };
  return (
    <>
      {unenriched && (
        <ViewState kind="learning" title="ASN enrichment pending">
          <p>Some hops have no ASN yet; AS blocks fill in once enrichment runs.</p>
        </ViewState>
      )}
      <dl class="facts facts-wide">
        <div>
          <dt>AS path before{before && after ? ' (struck through: no longer used)' : ''}</dt>
          <dd>{asPath(before, pair.diff.removedAsns, 'del')}</dd>
        </div>
        <div>
          <dt>AS path after{before && after ? ' (highlighted: newly used)' : ''}</dt>
          <dd>{asPath(after, pair.diff.addedAsns, 'ins')}</dd>
        </div>
      </dl>
      <PathGraph before={before} after={after} names={names} />
      <div class="heading-row">
        <h2 class="hop-tables-h">Hop tables</h2>
        <InfoTip text="TTL is the hop number: how many routers away from the probe each address is." label="TTL" />
      </div>
      <div class="path-compare">
        <PathColumn title="Before" side="before" path={before} sample={pair.before?.sample ?? null} diff={pair.diff} names={names} />
        <PathColumn title="After" side="after" path={after} sample={pair.after?.sample ?? null} diff={pair.diff} names={names} />
      </div>
    </>
  );
}

function PathColumn({
  title,
  side,
  path,
  sample,
  diff,
  names,
}: {
  title: string;
  side: 'before' | 'after';
  path: Path | null;
  sample: Sample | null;
  diff: PathDiff;
  names: AsnNames;
}) {
  const heading = `${title}${sample ? ` (${fmtTime(sample.measuredAt)})` : ''}`;
  if (!path) {
    return (
      <section class="path-column" aria-label={heading}>
        <h2>{heading}</h2>
        <p class="muted">No earlier path to compare with.</p>
      </section>
    );
  }
  const blocks = groupHops(path.hops);
  return (
    <section class="path-column" aria-label={heading}>
      <h2>{heading}</h2>
      {sample && (
        <p class="muted">
          {sample.reached ? 'Reached the target' : 'Did not reach the target'} · loss {fmtPct(sample.lossPct)} · RTT {fmtMs(sample.rttAvgMs)}
        </p>
      )}
      <ol class="as-blocks">
        {blocks.map((b, i) => {
          if (b.kind === 'unresolved') {
            const first = b.hops[0]!.ttl;
            const last = b.hops[b.hops.length - 1]!.ttl;
            return (
              <li key={i} class="as-block as-block-unresolved">
                <h3>
                  <span aria-hidden="true">{'\u2026'}</span> Unresolved segment
                </h3>
                <p>
                  {b.hops.length} hop{b.hops.length === 1 ? '' : 's'} (TTL {first}
                  {last !== first ? `\u2013${last}` : ''}) did not answer. Typically the cloud provider's internal network; not counted as loss.
                </p>
              </li>
            );
          }
          const mark = b.asn !== null && side === 'after' && diff.addedAsns.has(b.asn) ? 'added' : b.asn !== null && side === 'before' && diff.removedAsns.has(b.asn) ? 'removed' : null;
          return (
            <li key={i} class={`as-block${mark ? ` as-block-${mark}` : ''}`}>
              <h3>
                {names.label(b.asn, b.asnName)}
                <RoleTag role={names.role(b.asn)} />
                {mark && <span class={`tag tag-${mark}`}>{mark === 'added' ? '+ Added' : '\u2212 Removed'}</span>}
              </h3>
              <table class="data-table hop-table">
                <thead>
                  <tr>
                    <th scope="col">TTL</th>
                    <th scope="col">Address</th>
                    <th scope="col">Loss</th>
                    <th scope="col">Avg RTT</th>
                  </tr>
                </thead>
                <tbody>
                  {b.hops.map((h) => {
                    const changed = diff.changedTtls.has(h.ttl);
                    return (
                      <tr key={h.ttl} class={changed ? 'hop-changed' : undefined}>
                        <td>{h.ttl}</td>
                        <td>
                          {h.address}
                          {h.hostname && <span class="muted"> {h.hostname}</span>}
                          {changed && <span class="tag tag-changed">changed</span>}
                        </td>
                        <td>{fmtPct(h.lossPct)}</td>
                        <td>{fmtMs(h.rttAvgMs)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

const asnOf = (nodeId: string) => Number(nodeId.split(':')[1]);

/** Role tag next to a network's name (transit networks and unknown roles carry none). */
export function RoleTag({ role }: { role: ReturnType<AsnNames['role']> }) {
  if (!role || role === 'other') return null;
  return (
    <span class={`tag tag-role tag-role-${role}`} title={ASN_ROLE_META[role].description}>
      {ASN_ROLE_META[role].label}
    </span>
  );
}

const SANKEY_LABEL_MAX = 26;
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}\u2026` : s);

export function sankeyOption(data: api.AsPathsResponse, t: Theme, regionAsn?: number, names: AsnNames = NO_ASN_NAMES) {
  const asn = new Map(data.nodes.map((n) => [n.id, n.asn]));
  const label = (a: number) => (a === regionAsn ? `${names.label(a)} (region ASN)` : names.label(a));
  // The region ASN is a region-role ASN even before the directory answers.
  const roleOf = (a: number) => names.role(a) ?? (a === regionAsn ? 'region' : null);
  const colourOf = asnColourer(t, roleOf);
  const throughput = new Map<string, number>();
  for (const l of data.links) {
    throughput.set(l.source, (throughput.get(l.source) ?? 0) + l.value);
    throughput.set(l.target, (throughput.get(l.target) ?? 0) + l.value);
  }
  return {
    animation: false,
    aria: { enabled: true, label: { description: `AS_PATH Sankey for ${data.prefix}: ${data.nodes.length} AS positions, ${data.links.length} links. The table below lists every link.` } },
    tooltip: {
      trigger: 'item',
      formatter: (p: { dataType?: string; data: { source?: string; target?: string; value?: number; name?: string } }) => {
        if (p.dataType === 'edge') return esc(`${label(asn.get(p.data.source!) ?? asnOf(p.data.source!))} \u2192 ${label(asn.get(p.data.target!) ?? asnOf(p.data.target!))}: ${p.data.value} path${p.data.value === 1 ? '' : 's'}`);
        const id = p.data.name ?? '';
        const v = throughput.get(id) ?? 0;
        return esc(`${label(asn.get(id) ?? asnOf(id))}: on ${v} path link${v === 1 ? '' : 's'}`);
      },
    },
    series: [
      {
        type: 'sankey',
        left: 16,
        right: 160,
        top: 16,
        bottom: 16,
        nodeAlign: 'left',
        emphasis: { focus: 'adjacency' },
        label: {
          color: t.text,
          formatter: (p: { name: string }) => {
            const a = asn.get(p.name) ?? asnOf(p.name);
            return `${clip(names.label(a), SANKEY_LABEL_MAX)}${a === regionAsn ? ' (region ASN)' : ''}`;
          },
        },
        itemStyle: { borderColor: t.border },
        lineStyle: { color: 'gradient', opacity: 0.45 },
        // One colour per ASN wherever it sits in the path: by campaign role where known (the
        // region ASN always in the "ok" colour, this region's with a heavy outline).
        data: data.nodes.map((n) => ({
          name: n.id,
          itemStyle:
            n.asn === regionAsn ? { color: t.ok, borderColor: t.text, borderWidth: 2 } : { color: colourOf(n.asn) },
        })),
        links: data.links.map((l) => ({ source: l.source, target: l.target, value: l.value })),
      },
    ],
  };
}

/** Sankey links merged by ASN pair: the same hop can sit at different path positions. */
export function mergeAsLinks(data: api.AsPathsResponse): { from: number; to: number; paths: number }[] {
  const asn = new Map(data.nodes.map((n) => [n.id, n.asn]));
  const by = new Map<string, { from: number; to: number; paths: number }>();
  for (const l of data.links) {
    const from = asn.get(l.source) ?? asnOf(l.source);
    const to = asn.get(l.target) ?? asnOf(l.target);
    const k = `${from}>${to}`;
    const row = by.get(k) ?? { from, to, paths: 0 };
    row.paths += l.value;
    by.set(k, row);
  }
  return [...by.values()].sort((a, b) => b.paths - a.paths || a.from - b.from);
}

function SankeyTab({ pair, prefix }: { pair: PathPair; prefix: string | null }) {
  const { theme, regions } = useApp();
  const at = pair.at;
  const incident = useAsync(
    (signal) => (!prefix && pair.event?.incidentId ? call('getIncident', { path: { incidentId: pair.event.incidentId }, signal }) : Promise.resolve(null)),
    [prefix, pair.event?.incidentId],
  );
  const chosen = prefix ?? incident.data?.incident.summary?.prefixes[0] ?? null;
  const from = at ? toIso(Date.parse(at) - 15 * MINUTE) : null;
  const to = at ? toIso(Date.parse(at) + 15 * MINUTE) : null;
  const sankey = useAsync(
    (signal) => (chosen && from && to ? call('getAsPaths', { query: { prefix: chosen, from, to }, signal }) : Promise.resolve(null)),
    [chosen, from, to],
  );
  const region = regions.find((r) => r.id === pair.regionId);
  // One directory call once the paths are in (and none when this session already named them).
  const names = useAsnNames(sankey.data?.nodes.map((n) => n.asn) ?? [], !!sankey.data);
  const option = useMemo(() => (sankey.data ? sankeyOption(sankey.data, theme, region?.asn, names) : null), [sankey.data, theme, region?.asn, names]);
  const roles = useMemo(() => {
    const seen = new Set<string>();
    for (const n of sankey.data?.nodes ?? []) {
      const r = names.role(n.asn) ?? (n.asn === region?.asn ? 'region' : null);
      if (r && r !== 'other') seen.add(r);
    }
    return (['region', 'excluded_source', 'probe_network'] as const).filter((r) => seen.has(r));
  }, [sankey.data, names, region?.asn]);

  if (!chosen) {
    if (incident.status === 'loading') return <ViewState kind="loading" />;
    return (
      <ViewState kind="empty" title="No prefix for this item">
        <p>Open the drill-down from the region timeline, which knows the region's prefixes, to see AS paths.</p>
      </ViewState>
    );
  }
  if (sankey.status === 'error') return <ViewState kind="error" error={sankey.error} onRetry={sankey.reload} />;
  if (!sankey.data) return <ViewState kind="loading" title="Loading AS paths…" />;
  if (sankey.data.links.length === 0) {
    return (
      <ViewState kind="empty" title={`No streamed AS_PATHs for ${chosen}`}>
        <p>
          No BGP updates were observed for this prefix between {fmtTime(from)} and {fmtTime(to)}. Streaming runs around each window only.
        </p>
      </ViewState>
    );
  }
  return (
    <>
      <h2>How route collectors reach {chosen}</h2>
      <p class="muted">
        AS paths seen from {fmtTime(from)} to {fmtTime(to)}
        {region ? `; the region ASN is ${names.label(region.asn)}, drawn with a heavy outline` : ''}. Left is the collector's peer, right is the origin
        <InfoTip term="sankey" label="this chart" />. Hover a band for its path count.
      </p>
      {roles.length > 0 && (
        <ul class="network-key role-key" aria-label="Network colours by role">
          {roles.map((r) => (
            <li key={r}>
              <span class="swatch" aria-hidden="true" style={{ background: r === 'region' ? theme.ok : theme.asnRoles[r] }} /> {ASN_ROLE_META[r].label}
            </li>
          ))}
          <li>
            <span class="swatch" aria-hidden="true" style={{ background: theme.paths[0] }} /> other colours: {ASN_ROLE_META.other.label}
          </li>
        </ul>
      )}
      {option && <Chart option={option} height={Math.max(220, sankey.data.nodes.length * 34)} label={`AS_PATH Sankey for ${chosen}`} />}
      <table class="data-table">
        <caption>AS_PATH links</caption>
        <thead>
          <tr>
            <th scope="col">From</th>
            <th scope="col">To</th>
            <th scope="col">Paths</th>
          </tr>
        </thead>
        <tbody>
          {mergeAsLinks(sankey.data).map((l) => (
            <tr key={`${l.from}>${l.to}`}>
              <td>
                {names.label(l.from)}
                <RoleTag role={names.role(l.from)} />
              </td>
              <td>
                {names.label(l.to)}
                {region && l.to === region.asn ? <span class="tag tag-added">region ASN</span> : <RoleTag role={names.role(l.to)} />}
              </td>
              <td>{l.paths}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}
