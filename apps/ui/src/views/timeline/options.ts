import type { api } from '@routemon/contracts';
import { asLabel } from '../../lib/paths';
import { byTime, fmtTime } from '../../lib/time';
import type { Theme } from '../../theme/tokens';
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
export function timelineOption(data: api.TimelineResponse, model: TimelineModel, t: Theme) {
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
      { name: label ? 'window' : '', xAxis: data.window.start, itemStyle: { color: t.window }, label: { show: label, color: t.text, position: 'insideTopRight', fontSize: 10 } },
      { xAxis: data.window.end },
    ],
  ];
  const gapAreas = (gaps: api.TimelineResponse['bgpLane']['gaps']) =>
    gaps.map((g) => [
      { name: 'no data', xAxis: g.startedAt, itemStyle: { color: t.gap, borderColor: t.textMuted, borderType: 'dotted', borderWidth: 1 }, label: { color: t.text, fontSize: 10 } },
      { xAxis: g.endedAt ?? data.to },
    ]);
  const addGrid = (height: number, title: string) => {
    const index = grids.length;
    grids.push({ left: 64, right: 64, top, height });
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
      name: asLabel(asn),
      type: 'line',
      xAxisIndex: g0,
      yAxisIndex: yAxes.length - 1,
      stack: 'origins',
      step: 'end',
      symbol: 'none',
      lineStyle: { width: 1, color: t.paths[i % t.paths.length] },
      itemStyle: { color: t.paths[i % t.paths.length] },
      areaStyle: { opacity: 0.55 },
      endLabel: { show: true, formatter: asLabel(asn), color: t.text, fontSize: 10 },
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
    data: model.bgpEvents.map((e) => ({ value: [e.occurredAt, 100, e.id], symbol: EVENT_MARK[e.type].symbol, short: EVENT_MARK[e.type].short, name: EVENT_LABEL[e.type] })),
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
    xAxes.push({ ...xBase, gridIndex: g, axisLabel: { show: i === model.lanes.length - 1, color: t.textMuted } });
    yAxes.push({ ...yBase, gridIndex: g, type: 'value', min: 0, max: 100, name: 'loss %', nameTextStyle: { color: t.textMuted } });
    const lossAxis = yAxes.length - 1;
    yAxes.push({ ...yBase, gridIndex: g, type: 'value', position: 'right', name: 'RTT ms', nameTextStyle: { color: t.textMuted }, splitLine: { show: false } });
    const rttAxis = yAxes.length - 1;
    const ok = lane.points.filter((p) => p.status === 'ok');
    const pathAreas = lane.segments.map((s) => {
      const color = s.colorIndex >= 0 ? t.paths[s.colorIndex % t.paths.length]! : t.textMuted;
      return [
        { name: s.label, xAxis: s.start, itemStyle: { color: alpha(color, 0.22), borderColor: color, borderWidth: 1 }, label: { color: t.text, fontSize: 10, position: 'insideTopLeft' } },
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
      data: ok.map((p) => ({ value: [p.t, p.reached === false ? 100 : (p.lossPct ?? 0), p.sampleId] })),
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
      data: lane.events.map((e) => ({ value: [e.occurredAt, 92, e.id], symbol: EVENT_MARK[e.type].symbol, short: EVENT_MARK[e.type].short, name: EVENT_LABEL[e.type] })),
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
    tooltip: { trigger: 'item', confine: true },
    dataZoom: [
      { type: 'inside', xAxisIndex: allX, filterMode: 'none' },
      { type: 'slider', xAxisIndex: allX, bottom: 12, height: 22, filterMode: 'none', labelFormatter: (v: number) => fmtTime(new Date(v).toISOString()).slice(5, 16) },
    ],
    series,
  };
}
