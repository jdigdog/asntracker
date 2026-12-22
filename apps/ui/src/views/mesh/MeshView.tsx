import type { Region, Source, Target, api } from '@routemon/contracts';
import { useMemo, useRef, useState } from 'preact/hooks';
import { useApp } from '../../app/context';
import { StateBadge } from '../../components/StateBadge';
import { ViewState } from '../../components/ViewState';
import { useAsync } from '../../lib/useAsync';
import { fmtAgo, fmtMs, fmtPct, fmtTime, ms } from '../../lib/time';
import { placeCard, useDismiss, type CardPlacement } from '../../lib/floating';
import { CELL_STATES, displayState, STATE_META, type CellState } from '../../theme/tokens';
import { InfoTip } from '../../components/InfoTip';
import { Scrubber } from './Scrubber';
import { regionLabel } from '../../lib/regions';

export function sourceName(s: Source): string {
  return [s.metro, s.networkName].filter(Boolean).join(' \u00b7 ');
}

export function targetName(t: Target): string {
  return t.label ? `${t.label} (${t.host})` : t.host;
}

/** Sources by targets heatmap at one instant, with a scrubber over the selected range. */
export function MeshView() {
  const { campaign, range, route, now, go, mesh: meshAt } = useApp();
  const at = route.query.at ?? (ms(range.to) < ms(now) ? range.to : now);
  const mesh = useAsync((signal) => meshAt.at(campaign.id, at, signal), [campaign.id, at]);

  const setAt = (iso: string) => go('/mesh', { at: iso }, { replace: true });

  return (
    <div class="view view-mesh">
      <div class="view-head">
        <h1>Mesh overview</h1>
        <p class="muted">
          Each cell is one source probing one target at {fmtTime(at)}. Select a cell to open that pair in the region timeline.
        </p>
      </div>
      <Scrubber at={at} onChange={setAt} regions={mesh.data?.regions ?? []} />
      <MeshBody state={mesh} />
    </div>
  );
}

function MeshBody({ state }: { state: ReturnType<typeof useAsync<api.MeshResponse>> }) {
  if (state.status === 'error') return <ViewState kind="error" error={state.error} onRetry={state.reload} />;
  if (!state.data) return <ViewState kind="loading" title="Loading the mesh…" />;
  const data = state.data;
  if (data.sources.length === 0 || data.targets.length === 0) {
    return (
      <ViewState kind="empty" title="No sources or targets yet">
        <p>
          {data.sources.length === 0 ? 'No source slots are configured for this campaign.' : 'No targets are configured for this campaign.'} Admins add targets
          under Admin, Targets.
        </p>
      </ViewState>
    );
  }
  const allLearning = data.targets.every((t) => t.state === 'learning');
  return (
    <>
      {state.status === 'loading' && <p class="muted" role="status">Updating…</p>}
      {allLearning && (
        <ViewState kind="learning" title="Baselines are being learned">
          <p>Every target is new. Cells show “Learning” until each target has a baseline; no events are raised meanwhile.</p>
        </ViewState>
      )}
      <MeshSummary cells={data.cells} />
      <MeshGrid data={data} />
      <MeshLegend />
    </>
  );
}

function MeshSummary({ cells }: { cells: api.MeshResponse['cells'] }) {
  const counts = new Map<CellState, number>();
  for (const c of cells) {
    const s = displayState(c);
    counts.set(s, (counts.get(s) ?? 0) + 1);
  }
  return (
    <ul class="mesh-summary" aria-label="Cells by state">
      {CELL_STATES.filter((s) => counts.get(s)).map((s) => (
        <li key={s}>
          <StateBadge state={s} /> <strong>{counts.get(s)}</strong>
        </li>
      ))}
    </ul>
  );
}

export function MeshLegend() {
  return (
    <details class="legend">
      <summary>What the cell states mean</summary>
      <dl>
        {CELL_STATES.map((s) => (
          <div key={s}>
            <dt>
              <StateBadge state={s} />
            </dt>
            <dd>
              {STATE_META[s].description}
              {STATE_META[s].term && <InfoTip term={STATE_META[s].term} label={STATE_META[s].label} />}
            </dd>
          </div>
        ))}
      </dl>
    </details>
  );
}

/** Window start in ms; targets of regions without one sort first. */
const windowOrder = (r: Region | undefined) => (r ? ms(r.windowStart) : -Infinity);

function regionInWindow(r: Region | undefined, at: string) {
  return !!r && ms(at) >= ms(r.windowStart) && ms(at) <= ms(r.windowEnd);
}

function MeshGrid({ data }: { data: api.MeshResponse }) {
  const { link } = useApp();
  const regions = useMemo(() => new Map(data.regions.map((r) => [r.id, r])), [data.regions]);
  const targets = useMemo(
    () => [...data.targets].sort((a, b) => windowOrder(regions.get(a.regionId)) - windowOrder(regions.get(b.regionId)) || a.host.localeCompare(b.host)),
    [data.targets, regions],
  );
  const cells = useMemo(() => new Map(data.cells.map((c) => [`${c.sourceId}|${c.targetId}`, c])), [data.cells]);
  const grid = useRef<HTMLTableElement>(null);
  // One hover card for the whole grid, fixed to the viewport so the scroll container never clips it.
  const [card, setCard] = useState<{ ri: number; ci: number; place: CardPlacement } | null>(null);
  const show = (ri: number, ci: number, el: HTMLElement) => setCard({ ri, ci, place: placeCard(el.getBoundingClientRect(), { height: 240 }) });
  const hide = () => setCard(null);
  useDismiss(!!card, hide);
  const cardSource = card ? data.sources[card.ri] : undefined;
  const cardTarget = card ? targets[card.ci] : undefined;

  // Arrow keys move between cells (roving focus); Home/End jump within a row.
  const onKeyDown = (e: KeyboardEvent) => {
    const el = e.target as HTMLElement;
    const r = Number(el.dataset.row);
    const c = Number(el.dataset.col);
    if (Number.isNaN(r) || Number.isNaN(c)) return;
    const moves: Record<string, [number, number]> = {
      ArrowRight: [r, c + 1],
      ArrowLeft: [r, c - 1],
      ArrowDown: [r + 1, c],
      ArrowUp: [r - 1, c],
      Home: [r, 0],
      End: [r, targets.length - 1],
    };
    const next = moves[e.key];
    if (!next) return;
    const target = grid.current?.querySelector<HTMLElement>(`[data-row="${next[0]}"][data-col="${next[1]}"]`);
    if (target) {
      e.preventDefault();
      grid.current?.querySelectorAll<HTMLElement>('[data-row]').forEach((x) => (x.tabIndex = -1));
      target.tabIndex = 0;
      target.focus();
    }
  };

  return (
    <div class="mesh-scroll">
      <table class="mesh" ref={grid} onKeyDown={onKeyDown} aria-label={`Mesh at ${fmtTime(data.at)}: sources by targets`} aria-describedby="mesh-help">
        <caption id="mesh-help" class="visually-hidden">
          Rows are sources, columns are targets. Use the arrow keys to move between cells and Enter to open the pair in the region timeline.
        </caption>
        <thead>
          <tr>
            <th scope="col" class="mesh-corner">
              Source / Target
            </th>
            {targets.map((t) => {
              const r = regions.get(t.regionId);
              return (
                <th scope="col" key={t.id} class="mesh-col">
                  <span class="mesh-col-region">
                    {r ? `${regionLabel(r)} \u00b7 AS${r.asn}` : t.regionId}
                  </span>
                  <span class="mesh-col-host" title={t.host}>
                    {t.label ?? t.host}
                  </span>
                  {regionInWindow(r, data.at) && (
<span class="tag tag-window">in window</span>
                  )}
                  {t.state === 'learning' && (
<span class="tag tag-learning">learning</span>
                  )}
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {data.sources.map((s, ri) => (
            <tr key={s.id}>
              <th scope="row" class="mesh-row">
                {s.metro}
                {s.networkName && <span class="mesh-row-network">{s.asn ? `${s.networkName} (AS${s.asn})` : s.networkName}</span>}
              </th>
              {targets.map((t, ci) => {
                const cell = cells.get(`${s.id}|${t.id}`);
                const state: CellState = displayState(cell);
                const meta = STATE_META[state];
                const detail = [
                  meta.label,
                  cell?.lossPct != null ? `loss ${fmtPct(cell.lossPct)}` : null,
                  cell?.rttAvgMs != null ? `RTT ${fmtMs(cell.rttAvgMs)}` : null,
                  cell?.measuredAt ? `measured ${fmtTime(cell.measuredAt)}` : null,
                ]
                  .filter(Boolean)
                  .join(', ');
                return (
                  <td key={t.id} class={`mesh-cell state-${state}`}>
                    <a
                      href={link('/timeline', { region: t.regionId, source: s.id, target: t.id, at: data.at })}
                      data-row={ri}
                      data-col={ci}
                      tabIndex={ri === 0 && ci === 0 ? 0 : -1}
                      aria-label={`${sourceName(s)} to ${targetName(t)}: ${detail}. Open in region timeline.`}
                      data-state={state}
                      onMouseEnter={(e) => show(ri, ci, e.currentTarget as HTMLElement)}
                      onMouseLeave={hide}
                      onFocus={(e) => show(ri, ci, e.currentTarget as HTMLElement)}
                      onBlur={hide}
                    >
                      <span class="state-glyph" aria-hidden="true">
                        {meta.glyph}
                      </span>
                      <span class="mesh-cell-text" aria-hidden="true">
                        {state === 'degraded' || state === 'unreachable' ? fmtPct(cell?.lossPct) : meta.label}
                      </span>
                    </a>
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
      {card && cardSource && cardTarget && (
        <CellCard
          source={cardSource}
          target={cardTarget}
          region={regions.get(cardTarget.regionId)}
          cell={cells.get(`${cardSource.id}|${cardTarget.id}`)}
          at={data.at}
          style={card.place}
        />
      )}
    </div>
  );
}

/** Hover and focus card for one mesh cell: who probes whom, what was measured, and when. */
function CellCard({
  source,
  target,
  region,
  cell,
  at,
  style,
}: {
  source: Source;
  target: Target;
  region: Region | undefined;
  cell: api.MeshResponse['cells'][number] | undefined;
  at: string;
  style: Record<string, string>;
}) {
  const state: CellState = displayState(cell);
  const meta = STATE_META[state];
  const probe = source.lastProbe;
  const probeDiffers = probe?.network && probe.network !== source.networkName;
  return (
    // The link's accessible name already carries these facts; the card is the visual version.
    <div class="cell-card cell-card-open" style={style} aria-hidden="true">
      <strong>
        {source.metro}
        {source.networkName ? ` \u00b7 ${source.networkName}` : ''} {'\u2192'} {target.label ?? target.host}
      </strong>
      <span>
        {meta.glyph} {meta.label}: {meta.description}
      </span>
      <dl>
        <dt>Target</dt>
        <dd>
          {target.host}
          {region ? `, ${regionLabel(region)}` : ''}
        </dd>
        {source.asn !== null && (
          <>
            <dt>Source network</dt>
            <dd>
              AS{source.asn}
              {source.networkName ? ` ${source.networkName}` : ''}
            </dd>
          </>
        )}
        {probeDiffers && (
          <>
            <dt>Probe used</dt>
            <dd>
              {probe.network}
              {probe.city ? `, ${probe.city}` : ''}
            </dd>
          </>
        )}
        {region && (
          <>
            <dt>Region ASN on path</dt>
            <dd>{cell?.onRegionAsn === true ? `yes, AS${region.asn}` : cell?.onRegionAsn === false ? `no, AS${region.asn} not crossed` : state === 'shifted_pending' ? 'not known yet: networks on this path are pending' : 'not known'}</dd>
          </>
        )}
        <dt>Loss</dt>
        <dd>{fmtPct(cell?.lossPct)}</dd>
        <dt>Avg RTT</dt>
        <dd>{fmtMs(cell?.rttAvgMs)}</dd>
        <dt>Measured</dt>
        <dd>{cell?.measuredAt ? `${fmtAgo(cell.measuredAt, at)} (${fmtTime(cell.measuredAt)})` : 'no sample near this instant'}</dd>
      </dl>
      <span class="cell-card-hint">Select to open this pair in the region timeline.</span>
    </div>
  );
}
