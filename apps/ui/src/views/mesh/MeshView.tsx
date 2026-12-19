import type { Region, Source, Target, api } from '@routemon/contracts';
import { useMemo, useRef } from 'preact/hooks';
import { useApp } from '../../app/context';
import { StateBadge } from '../../components/StateBadge';
import { ViewState } from '../../components/ViewState';
import { useAsync } from '../../lib/useAsync';
import { fmtMs, fmtPct, fmtTime, ms } from '../../lib/time';
import { CELL_STATES, STATE_META, type CellState } from '../../theme/tokens';
import { Scrubber } from './Scrubber';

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
  for (const c of cells) counts.set(c.state, (counts.get(c.state) ?? 0) + 1);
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
            <dd>{STATE_META[s].description}</dd>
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
                  <span class="mesh-col-region">{r?.name ?? t.regionId}</span>
                  <span class="mesh-col-host">{t.label ?? t.host}</span>
                  {regionInWindow(r, data.at) && <span class="tag tag-window">in window</span>}
                  {t.state === 'learning' && <span class="tag">learning</span>}
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {data.sources.map((s, ri) => (
            <tr key={s.id}>
              <th scope="row" class="mesh-row">
                {sourceName(s)}
              </th>
              {targets.map((t, ci) => {
                const cell = cells.get(`${s.id}|${t.id}`);
                const state: CellState = cell?.state ?? 'no_data';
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
                      title={detail}
                      data-state={state}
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
    </div>
  );
}
