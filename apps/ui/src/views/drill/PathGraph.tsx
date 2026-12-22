import type { Path } from '@routemon/contracts';
import { useMemo, useRef, useState } from 'preact/hooks';
import { InfoTip } from '../../components/InfoTip';
import { placeCard, useDismiss, type CardPlacement } from '../../lib/floating';
import { useApp } from '../../app/context';
import { asnColourer } from '../../lib/asnColours';
import { NO_ASN_NAMES, type AsnNames } from '../../lib/asnNames';
import { asPathOf } from '../../lib/paths';
import { ASN_ROLE_META } from '../../theme/tokens';
import { layoutPathGraph, type GraphNode, type Side } from '../../lib/pathGraph';
import { fmtMs, fmtPct } from '../../lib/time';

const COL_W = 132;
const ROW_H = 92;
const PAD_X = 48;
const PAD_Y = 34;
const R = 13;


const SIDE_TEXT: Record<Side, string> = {
  both: 'In both paths',
  before: 'Only in the path before (removed)',
  after: 'Only in the path after (added)',
};

function nodeTitle(n: GraphNode): string {
  if (n.kind === 'source') return 'Probe';
  if (n.kind === 'silent') return `${n.ttlTo - n.ttlFrom + 1} silent hop${n.ttlTo === n.ttlFrom ? '' : 's'}`;
  return n.hop?.address ?? `hop ${n.ttlFrom}`;
}

function roleText(names: AsnNames, asn: number | null): string | null {
  const role = names.role(asn);
  return role && role !== 'other' ? ASN_ROLE_META[role].label : null;
}

function nodeLabel(n: GraphNode, compare: boolean, names: AsnNames): string {
  const h = n.hop;
  const parts = [nodeTitle(n)];
  if (h?.hostname) parts.push(h.hostname);
  if (n.asn !== null) parts.push(names.label(n.asn, n.asnName));
  const role = roleText(names, n.asn);
  if (role) parts.push(role);
  if (n.kind === 'hop') parts.push(`hop ${n.ttlFrom}`, `loss ${fmtPct(h?.lossPct)}`, `average RTT ${fmtMs(h?.rttAvgMs)}`);
  if (n.kind === 'silent') parts.push(`hops ${n.ttlFrom} to ${n.ttlTo} did not answer; not counted as loss`);
  if (compare && n.kind !== 'source') parts.push(SIDE_TEXT[n.side]);
  return parts.join(', ');
}

/**
 * Path visualization: the probe on the left, the target on the right, one node per answering
 * address. Shared hops run along the middle; hops the old path used sit above with dashed red
 * links, hops the new path uses sit below with green links. Node colour is the network (AS), by
 * campaign role where known; a red ring is loss. The hop tables below carry the same data as text.
 */
export function PathGraph({ before, after, names = NO_ASN_NAMES }: { before: Path | null; after: Path | null; names?: AsnNames }) {
  const { theme } = useApp();
  // Distinct transit colours in order of first appearance on the drawn paths.
  const colour = useMemo(() => asnColourer(theme, (a) => names.role(a)), [theme, names]);
  const g = useMemo(() => layoutPathGraph(before, after), [before, after]);
  const [card, setCard] = useState<{ n: GraphNode; place: CardPlacement } | null>(null);
  // Roving focus: one tab stop for the graph, arrow keys move along it in reading order.
  const order = useMemo(() => [...g.nodes].sort((a, b) => a.col - b.col || a.row - b.row), [g]);
  const [chosen, setActive] = useState(0);
  // A new, shorter pair of paths must not leave the graph without a tab stop.
  const active = order[chosen] ? chosen : 0;
  const svg = useRef<SVGSVGElement>(null);
  const onKeyDown = (e: KeyboardEvent) => {
    const step: Record<string, number> = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? order.length - 1 : step[e.key] !== undefined ? active + step[e.key]! : -1;
    if (next < 0 || next >= order.length) return;
    e.preventDefault();
    setActive(next);
    svg.current?.querySelector<SVGGElement>(`[data-node="${CSS.escape(order[next]!.id)}"]`)?.focus();
  };
  const rowY = new Map(g.rowsUsed.map((r, i) => [r, PAD_Y + i * ROW_H]));
  const pos = new Map(g.nodes.map((n) => [n.id, { x: PAD_X + n.col * COL_W, y: rowY.get(n.row)! }]));
  const width = PAD_X * 2 + Math.max(0, g.cols - 1) * COL_W;
  const height = PAD_Y + (g.rowsUsed.length - 1) * ROW_H + 52;
  // Networks by ASN, tagged added or removed by whether the ASN is on only one of the two paths
  // (an address can stay put while the AS announcing it changes).
  const networks = useMemo(() => {
    const inBefore = new Set(asPathOf(before?.hops ?? []));
    const inAfter = new Set(asPathOf(after?.hops ?? []));
    const m = new Map<number, { name: string | null; change: 'added' | 'removed' | null }>();
    for (const h of [...(before?.hops ?? []), ...(after?.hops ?? [])]) {
      if (h.asn === null) continue;
      const change = !g.compare ? null : !inBefore.has(h.asn) ? 'added' : !inAfter.has(h.asn) ? 'removed' : null;
      const e = m.get(h.asn) ?? { name: null, change };
      e.name ??= h.asnName;
      m.set(h.asn, e);
    }
    return [...m];
  }, [before, after, g.compare]);

  const show = (n: GraphNode, el: Element) => setCard({ n, place: placeCard(el.getBoundingClientRect(), { height: 200 }) });
  const hide = () => setCard(null);
  useDismiss(!!card, hide);

  return (
    <section class="path-graph" aria-labelledby="path-graph-h">
      <div class="heading-row">
        <h2 id="path-graph-h">Path visualization</h2>
        <InfoTip text="Each circle is a router that answered the probe, left to right from the probe to the target. Colour is the network (AS) it belongs to: green for the region ASN, and one colour each for excluded and probe networks, as the network list below says. A red ring means it lost packets. Hover or focus a circle for details." label="path visualization" />
      </div>
      {g.compare && (
        <p class="muted small path-graph-key">
          <span class="key-line key-both" aria-hidden="true" /> both paths <span class="key-line key-before" aria-hidden="true" /> before only (removed){' '}
          <span class="key-line key-after" aria-hidden="true" /> after only (added) <span class="key-ring" aria-hidden="true" /> loss
        </p>
      )}
      <div class="path-graph-scroll">
        <svg
          ref={svg}
          width={width}
          height={height}
          viewBox={`0 0 ${width} ${height}`}
          role="group"
          aria-label={`Path visualization, ${g.nodes.length} nodes; arrow keys move between them. The hop tables below list the same hops.`}
          onKeyDown={onKeyDown}
        >
          {g.links.map((l) => {
            const a = pos.get(l.from)!;
            const b = pos.get(l.to)!;
            return (
              <line
                key={`${l.from}>${l.to}`}
                class={`pg-link pg-link-${l.side}`}
                x1={a.x}
                y1={a.y}
                x2={b.x}
                y2={b.y}
              />
            );
          })}
          {g.nodes.map((n) => {
            const p = pos.get(n.id)!;
            const loss = n.hop?.lossPct ?? 0;
            const sub = n.kind === 'hop' ? [n.asn !== null ? `AS${n.asn}` : null, n.hop?.rttAvgMs != null ? fmtMs(n.hop.rttAvgMs) : null].filter(Boolean).join(' \u00b7 ') : '';
            return (
              <g
                key={n.id}
                class={`pg-node pg-node-${n.kind} pg-side-${n.side}`}
                transform={`translate(${p.x} ${p.y})`}
                data-node={n.id}
                tabindex={order[active]?.id === n.id ? 0 : -1}
                role="img"
                aria-label={nodeLabel(n, g.compare, names)}
                onMouseEnter={(e) => show(n, e.currentTarget)}
                onMouseLeave={hide}
                onFocus={(e) => (setActive(order.indexOf(n)), show(n, e.currentTarget))}
                onBlur={hide}
              >
                <circle r={R + 6} class="pg-focus-ring" />
                {n.kind === 'silent' ? (
                  <rect x={-R} y={-R} width={R * 2} height={R * 2} rx={4} class="pg-silent" />
                ) : (
                  <circle r={R} style={{ fill: n.kind === 'source' ? 'var(--text)' : colour(n.asn) }} class={loss > 0 ? 'pg-loss' : undefined} />
                )}
                {n.kind === 'silent' && (
                  <text class="pg-glyph" y={4}>
                    {'\u2026'}
                  </text>
                )}
                <text class="pg-label" y={R + 14}>
                  {truncate(nodeTitle(n), 18)}
                </text>
                {sub && (
                  <text class="pg-sub" y={R + 27}>
                    {sub}
                  </text>
                )}
                {loss > 0 && (
                  <text class="pg-loss-text" y={-R - 5}>
                    {fmtPct(loss)} loss
                  </text>
                )}
              </g>
            );
          })}
        </svg>
      </div>
      {networks.length > 0 && (
        <ul class="network-key" aria-label="Networks on these paths">
          {networks.map(([asn, e]) => (
            <li key={asn}>
              <span class="swatch" style={{ background: colour(asn) }} aria-hidden="true" /> <strong>AS{asn}</strong>{' '}
              {names.name(asn, e.name) ?? <span class="muted">name pending</span>}
              {roleText(names, asn) && <span class={`tag tag-role tag-role-${names.role(asn)}`}>{roleText(names, asn)}</span>}
              {e.change === 'added' && <span class="tag tag-added">+ added</span>}
              {e.change === 'removed' && <span class="tag tag-removed">{'\u2212'} removed</span>}
            </li>
          ))}
        </ul>
      )}
      {card && <NodeCard n={card.n} compare={g.compare} style={card.place} names={names} />}
    </section>
  );
}

const truncate = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}\u2026` : s);

function NodeCard({ n, compare, style, names }: { n: GraphNode; compare: boolean; style: Record<string, string>; names: AsnNames }) {
  const h = n.hop;
  const b = n.beforeHop;
  const rttChanged = compare && n.side === 'both' && b?.rttAvgMs != null && h?.rttAvgMs != null && Math.abs(b.rttAvgMs - h.rttAvgMs) >= 0.5;
  const lossChanged = compare && n.side === 'both' && b && h && b.lossPct !== h.lossPct;
  return (
    // The node's accessible name carries these facts; the card is the visual version.
    <div class="cell-card cell-card-open" style={style} aria-hidden="true">
      <strong>{nodeTitle(n)}</strong>
      {h?.hostname && <span>{h.hostname}</span>}
      <dl>
        {n.asn !== null && (
          <>
            <dt>Network</dt>
            <dd>
              {names.label(n.asn, n.asnName)}
              {roleText(names, n.asn) ? ` (${roleText(names, n.asn)})` : ''}
            </dd>
          </>
        )}
        {n.kind !== 'source' && (
          <>
            <dt>Hop</dt>
            <dd>{n.ttlFrom === n.ttlTo ? n.ttlFrom : `${n.ttlFrom}\u2013${n.ttlTo}`}</dd>
          </>
        )}
        {n.kind === 'hop' && (
          <>
            <dt>Loss</dt>
            <dd>
              {fmtPct(h?.lossPct)}
              {lossChanged ? ` (was ${fmtPct(b.lossPct)})` : ''}
            </dd>
            <dt>Avg RTT</dt>
            <dd>
              {fmtMs(h?.rttAvgMs)}
              {rttChanged ? ` (was ${fmtMs(b.rttAvgMs)})` : ''}
            </dd>
          </>
        )}
        {compare && n.kind !== 'source' && (
          <>
            <dt>Path</dt>
            <dd>{SIDE_TEXT[n.side]}</dd>
          </>
        )}
      </dl>
      {n.kind === 'silent' && <span class="cell-card-hint">These hops did not answer. Usually the cloud provider's internal network; not counted as loss.</span>}
    </div>
  );
}
