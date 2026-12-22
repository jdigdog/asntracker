import type { AsnRole, api } from '@routemon/contracts';
import { asLabel } from '../../lib/paths';
import { asnColourer } from '../../lib/asnColours';
import { NO_ASN_NAMES, type AsnNames } from '../../lib/asnNames';
import { byTime, fmtMs, fmtPct, fmtTick, fmtTime } from '../../lib/time';
import type { Theme } from '../../theme/tokens';
import { esc } from '../../lib/html';
import { EVENT_LABEL, EVENT_MARK, type TimelineModel } from './model';

/** Layout constants (px). */
const TOP = 36;
const GAP = 46;
const ORIGIN_H = 70;
const UPDATES_H = 54;
const LANE_H = 84;
const BOTTOM = 64;

export function timelineHeight(laneCount: number): number {
  return TOP + ORIGIN_H + GAP + UPDATES_H + GAP + laneCount * (LANE_H + GAP) + BOTTOM;
}

const alpha = (hex: string, a: number) => {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  return m ? `rgba(${parseInt(m[1]!, 16)}, ${parseInt(m[2]!, 16)}, ${parseInt(m[3]!, 16)}, ${a})` : hex;
};

/**
 * The region timeline as one ECharts option: BGP origin bands and update bursts on top, then
 * one lane per source with path colouring (and P-labels), loss bars, RTT line, event markers,
 * window shading and coverage gaps. Series ids carry what a click needs.
 */
export interface TimelineExtras {
  /** Plain-words description of an AS path hash, e.g. "via <ASN> <network name>". */
  pathText?: (hash: string | null) => string;
  /** The region ASN, labelled as such in the origin panel. */
  regionAsn?: number;
  /** ASN directory names: origin labels. Colours do not use it, so they never move when it answers. */
  names?: AsnNames;
  /** The campaign's excluded (legacy origin) networks: their role colour from the first render. */
  excludedAsns?: readonly number[];
}

export function timelineOption(data: api.TimelineResponse, model: TimelineModel, t: Theme, extras: TimelineExtras = {}) {
  const pathText = extras.pathText ?? (() => '');
  const names = extras.names ?? NO_ASN_NAMES;
  const originLabel = (asn: number) => (asn === extras.regionAsn ? `${names.label(asn)} (region ASN, new)` : names.label(asn));
  // Origin bands take their role colour from the first render: the region ASN and the
  // campaign's excluded networks are known up front, so colours do not change when directory
  // names arrive (directory roles are not used for colour here for the same reason). Other
  // origins take distinct transit colours in sorted ASN order.
  const excluded = new Set(extras.excludedAsns ?? []);
  const upfrontRole = (asn: number): AsnRole | null => (asn === extras.regionAsn ? 'region' : excluded.has(asn) ? 'excluded_source' : null);
  const colourOf = asnColourer(t, upfrontRole);
  const originColours = new Map(model.originAsns.map((asn) => [asn, colourOf(asn)]));
  const originColour = (asn: number) => originColours.get(asn) ?? colourOf(asn);
  const grids: object[] = [];
  const xAxes: object[] = [];
  const yAxes: object[] = [];
  const titles: object[] = [];
  const series: object[] = [];
  let top = TOP;
  const xBase = { type: 'time', min: data.from, max: data.to, axisLine: { lineStyle: { color: t.border } }, axisLabel: { show: false }, splitLine: { show: false } };
  const yBase = { axisLabel: { color: t.textMuted, fontSize: 10 }, axisLine: { lineStyle: { color: t.border } }, splitLine: { lineStyle: { color: alpha(t.border, 0.25) } } };
  const windowArea = (label: boolean) => [
    [
      { name: label ? 'window' : '', xAxis: data.window.start, itemStyle: { color: t.window }, label: { show: label, color: t.text, position: 'insideTop', fontSize: 10 } },
      { xAxis: data.window.end },
    ],
  ];
  const gapAreas = (gaps: api.TimelineResponse['bgpLane']['gaps']) =>
    gaps.map((g) => [
      { name: 'no data', xAxis: g.startedAt, itemStyle: { color: t.gap, borderColor: t.textMuted, borderType: 'dotted', borderWidth: 1 }, label: { color: t.text, fontSize: 10 } },
      { xAxis: g.endedAt ?? data.to },
    ]);
  const span = Math.max(1, Date.parse(data.to) - Date.parse(data.from));
  /** Markers closer than 1.5% of the range are stepped down so they don't sit on each other. */
  const stagger = (events: readonly api.TimelineResponse['events'][number][], top: number) => {
    let lastT = -Infinity;
    let y = top;
    return events.map((e) => {
      const at = Date.parse(e.occurredAt);
      y = at - lastT < span * 0.015 ? Math.max(top - 60, y - 20) : top;
      lastT = at;
      return { e, y };
    });
  };
  const pathName = (hash: string | null) => {
    const l = hash ? model.labels.get(hash) : undefined;
    const via = pathText(hash);
    return l ? `${l.label}${via ? ` ${via}` : ''}` : 'unknown path';
  };
  const addGrid = (height: number, title: string) => {
    const index = grids.length;
    grids.push({ left: 64, right: 96, top, height });
    titles.push({ text: title, left: 64, top: top - 22, textStyle: { color: t.text, fontSize: 12, fontWeight: 600 } });
    top += height + GAP;
    return index;
  };

  /* ----- BGP: origin share per ASN ----- */
  const g0 = addGrid(ORIGIN_H, `BGP origins (% of peers) ${model.prefixes.join(', ')}`);
  xAxes.push({ ...xBase, gridIndex: g0 });
  yAxes.push({ ...yBase, gridIndex: g0, type: 'value', min: 0, max: 100, name: '%', nameTextStyle: { color: t.textMuted } });
  const states = [...data.bgpLane.states].sort((a, b) => byTime(a.polledAt, b.polledAt));
  model.originAsns.forEach((asn, i) => {
    series.push({
      id: `bgp-origin-${asn}`,
      name: originLabel(asn),
      type: 'line',
      xAxisIndex: g0,
      yAxisIndex: yAxes.length - 1,
      stack: 'origins',
      step: 'end',
      symbol: 'none',
      lineStyle: { width: 1, color: originColour(asn) },
      itemStyle: { color: originColour(asn) },
      areaStyle: { opacity: 0.55 },
      endLabel: { show: true, formatter: asn === extras.regionAsn ? `${asLabel(asn)} (new)` : asLabel(asn), color: t.text, fontSize: 10 },
      data: states.map((s) => [s.polledAt, Math.round((s.origins.find((o) => o.asn === asn)?.peerShare ?? 0) * 1000) / 10]),
      ...(i === 0 ? { markArea: { silent: true, data: [...windowArea(true), ...gapAreas(data.bgpLane.gaps)] } } : {}),
    });
  });
  series.push({
    id: 'bgp-events',
    name: 'BGP events',
    type: 'scatter',
    xAxisIndex: g0,
    yAxisIndex: yAxes.length - 1,
    symbolSize: 14,
    itemStyle: { color: t.text, borderColor: t.surface, borderWidth: 1 },
    label: { show: true, position: 'top', color: t.text, fontSize: 10, formatter: (p: { data: { short: string } }) => p.data.short },
    data: stagger(model.bgpEvents, 100).map(({ e, y }) => ({ value: [e.occurredAt, y, e.id], symbol: EVENT_MARK[e.type].symbol, short: EVENT_MARK[e.type].short, name: EVENT_LABEL[e.type], severity: e.severity, prefix: e.prefix })),
    z: 10,
  });

  /* ----- BGP: update bursts and collector visibility ----- */
  const g1 = addGrid(UPDATES_H, 'BGP updates per bucket and collectors seeing the prefix');
  xAxes.push({ ...xBase, gridIndex: g1 });
  yAxes.push({ ...yBase, gridIndex: g1, type: 'value', minInterval: 1, name: 'updates', nameTextStyle: { color: t.textMuted } });
  const updatesAxis = yAxes.length - 1;
  yAxes.push({ ...yBase, gridIndex: g1, type: 'value', minInterval: 1, position: 'right', name: 'collectors', nameTextStyle: { color: t.textMuted }, splitLine: { show: false } });
  const collectorsAxis = yAxes.length - 1;
  series.push(
    {
      id: 'bgp-announcements',
      name: 'Announcements',
      type: 'bar',
      xAxisIndex: g1,
      yAxisIndex: updatesAxis,
      stack: 'updates',
      barMaxWidth: 8,
      itemStyle: { color: t.paths[0] },
      data: data.bgpLane.updateBuckets.map((b) => [b.at, b.announcements]),
      markArea: { silent: true, data: [...windowArea(false), ...gapAreas(data.bgpLane.gaps)] },
    },
    {
      id: 'bgp-withdrawals',
      name: 'Withdrawals',
      type: 'bar',
      xAxisIndex: g1,
      yAxisIndex: updatesAxis,
      stack: 'updates',
      barMaxWidth: 8,
      itemStyle: { color: t.loss, decal: { symbol: 'rect', dashArrayX: [1, 0], dashArrayY: [2, 3], rotation: Math.PI / 4 } },
      data: data.bgpLane.updateBuckets.map((b) => [b.at, b.withdrawals]),
    },
    {
      id: 'bgp-collectors',
      name: 'Collectors',
      type: 'line',
      xAxisIndex: g1,
      yAxisIndex: collectorsAxis,
      step: 'end',
      symbol: 'none',
      lineStyle: { color: t.text, width: 1, type: 'dashed' },
      itemStyle: { color: t.text },
      data: states.map((s) => [s.polledAt, s.collectorCount]),
    },
  );

  /* ----- one lane per source ----- */
  model.lanes.forEach((lane, i) => {
    const g = addGrid(LANE_H, `${lane.selected ? '\u25b6 ' : ''}${lane.title}`);
    xAxes.push({ ...xBase, gridIndex: g, axisLabel: { show: i === model.lanes.length - 1, color: t.textMuted, formatter: fmtTick } });
    yAxes.push({ ...yBase, gridIndex: g, type: 'value', min: 0, max: 100, name: 'loss %', nameTextStyle: { color: t.textMuted } });
    const lossAxis = yAxes.length - 1;
    yAxes.push({ ...yBase, gridIndex: g, type: 'value', position: 'right', name: 'RTT ms', nameTextStyle: { color: t.textMuted }, splitLine: { show: false } });
    const rttAxis = yAxes.length - 1;
    const ok = lane.points.filter((p) => p.status === 'ok');
    const pathAreas = lane.segments.map((s) => {
      const color = s.colorIndex >= 0 ? t.paths[s.colorIndex % t.paths.length]! : t.textMuted;
      return [
        {
          name: s.balanced ? `${s.label} load-balanced` : s.label,
          xAxis: s.start,
          itemStyle: { color: alpha(color, s.balanced ? 0.12 : 0.22), borderColor: color, borderWidth: 1, borderType: s.balanced ? 'dashed' : 'solid' },
          label: { color: t.text, fontSize: 10, position: 'insideTopLeft' },
        },
        { xAxis: s.end },
      ];
    });
    series.push({
      id: `lane-${i}-loss`,
      name: `${lane.title} loss`,
      type: 'bar',
      xAxisIndex: g,
      yAxisIndex: lossAxis,
      barMaxWidth: 6,
      barMinHeight: 0,
      itemStyle: { color: t.loss },
      data: ok.map((p) => ({
        value: [p.t, p.reached === false ? 100 : (p.lossPct ?? 0), p.sampleId],
        path: pathName(p.asHash),
        lane: lane.title,
        unreached: p.reached === false,
      })),
      markArea: { silent: true, data: [...windowArea(i === 0), ...pathAreas, ...gapAreas(lane.gaps)] },
    });
    // RTT with a break at every gap and every sample without a result.
    const rtt: (string | number | null)[][] = [];
    const breaks = new Set(lane.gaps.map((x) => x.startedAt));
    for (const p of lane.points) {
      if (p.status !== 'ok' || p.reached === false || p.rttAvgMs === null) rtt.push([p.t, null, p.sampleId]);
      else rtt.push([p.t, p.rttAvgMs, p.sampleId]);
      if (breaks.has(p.t)) rtt.push([new Date(Date.parse(p.t) + 1000).toISOString(), null, null]);
    }
    series.push({
      id: `lane-${i}-rtt`,
      name: `${lane.title} RTT`,
      type: 'line',
      xAxisIndex: g,
      yAxisIndex: rttAxis,
      connectNulls: false,
      symbol: 'circle',
      symbolSize: 3,
      showSymbol: ok.length < 200,
      lineStyle: { color: t.rtt, width: 1.25 },
      itemStyle: { color: t.rtt },
      data: rtt,
    });
    series.push({
      id: `lane-${i}-events`,
      name: `${lane.title} events`,
      type: 'scatter',
      xAxisIndex: g,
      yAxisIndex: lossAxis,
      symbolSize: 13,
      itemStyle: { color: t.text, borderColor: t.surface, borderWidth: 1 },
      label: { show: true, position: 'top', color: t.text, fontSize: 10, formatter: (p: { data: { short: string } }) => p.data.short },
      data: stagger(lane.events, 92).map(({ e, y }) => ({ value: [e.occurredAt, y, e.id], symbol: EVENT_MARK[e.type].symbol, short: EVENT_MARK[e.type].short, name: EVENT_LABEL[e.type], severity: e.severity })),
      z: 10,
    });
  });

  const allX = xAxes.map((_, i) => i);
  return {
    animation: false,
    backgroundColor: 'transparent',
    textStyle: { color: t.text },
    aria: {
      enabled: true,
      label: {
        description: `Region timeline from ${fmtTime(data.from)} to ${fmtTime(data.to)} at ${data.resolution} resolution: BGP origins, update bursts, and ${model.lanes.length} source lanes. The tables below give the same data as text.`,
      },
    },
    title: titles,
    grid: grids,
    xAxis: xAxes,
    yAxis: yAxes,
    axisPointer: { link: [{ xAxisIndex: 'all' }] },
    tooltip: { trigger: 'axis', confine: true, axisPointer: { type: 'line', lineStyle: { color: t.textMuted, type: 'dashed' } }, formatter: tooltipText },
    dataZoom: [
      // The chart is taller than the screen, so a plain wheel must scroll the page: zoom only
      // with Ctrl held (a trackpad pinch sends Ctrl+wheel). The view also passes the Chart
      // pageWheel, because ECharts stops plain wheel events over the grids regardless.
      { type: 'inside', xAxisIndex: allX, filterMode: 'none', zoomOnMouseWheel: 'ctrl', moveOnMouseWheel: false },
      { type: 'slider', xAxisIndex: allX, bottom: 12, height: 22, filterMode: 'none', labelFormatter: (v: number) => fmtTime(new Date(v).toISOString()).slice(5, 16) },
    ],
    series,
  };
}


interface TooltipParam {
  seriesId?: string;
  seriesName?: string;
  axisValue?: number | string;
  marker?: string;
  value?: unknown;
  data?: { value?: unknown[]; path?: string; lane?: string; unreached?: boolean; name?: string; severity?: string; prefix?: string | null } | unknown[];
}

/**
 * Crosshair tooltip: everything in the hovered panel at that instant, in words. ECharts renders
 * the string as HTML, so every value is escaped.
 */
export function tooltipText(raw: TooltipParam | TooltipParam[]): string {
  const list = Array.isArray(raw) ? raw : [raw];
  if (list.length === 0) return '';
  const head = list[0]!.axisValue;
  const lines: string[] = [];
  if (head !== undefined) lines.push(`<strong>${esc(fmtTime(new Date(typeof head === 'number' ? head : Date.parse(head)).toISOString()))}</strong>`);
  for (const p of list) {
    const id = p.seriesId ?? '';
    const d = (Array.isArray(p.data) ? { value: p.data } : (p.data ?? {})) as Exclude<TooltipParam['data'], unknown[] | undefined>;
    const v = d.value ?? (Array.isArray(p.value) ? p.value : []);
    const y = v[1];
    const mark = p.marker ?? '';
    if (id.startsWith('bgp-origin-')) lines.push(`${mark}${esc(p.seriesName)} is origin for ${esc(y)}% of peers`);
    else if (id === 'bgp-announcements' || id === 'bgp-withdrawals') lines.push(`${mark}${esc(p.seriesName)}: ${esc(y)}`);
    else if (id === 'bgp-collectors') lines.push(`${mark}Collectors seeing the prefix: ${esc(y)}`);
    else if (id.endsWith('-events')) lines.push(`${mark}<strong>${esc(d.name)}</strong>${d.severity ? `, ${esc(d.severity)} severity` : ''}${d.prefix ? ` (${esc(d.prefix)})` : ''}. Click for detail.`);
    else if (/-loss$/.test(id)) {
      if (d.lane) lines.push(`${mark}<strong>${esc(d.lane)}</strong>`);
      lines.push(`${d.lane ? '&nbsp;&nbsp;' : mark}Path ${esc(d.path ?? 'unknown')}`);
      lines.push(d.unreached ? '&nbsp;&nbsp;Did not reach the target' : `&nbsp;&nbsp;Loss ${esc(fmtPct(typeof y === 'number' ? y : null))}`);
    } else if (/-rtt$/.test(id) && typeof y === 'number') lines.push(`&nbsp;&nbsp;RTT ${esc(fmtMs(y))}`);
  }
  return lines.join('<br/>');
}
