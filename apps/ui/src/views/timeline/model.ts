import type { CoverageGap, Event, EventType, Source, Target, api } from '@routemon/contracts';
import { pathLabels } from '../../lib/paths';
import { byTime } from '../../lib/time';

/** A run of consecutive usable samples on one AS path. */
export interface PathSegment {
  asHash: string | null;
  label: string;
  colorIndex: number;
  start: string;
  end: string;
  samples: number;
  /** Set when the run alternated between two paths sample by sample (likely ECMP): both hashes. */
  balanced?: [string | null, string | null];
}

export interface Lane {
  key: string;
  sourceId: string;
  targetId: string;
  title: string;
  selected: boolean;
  points: api.TimelinePoint[];
  segments: PathSegment[];
  gaps: CoverageGap[];
  events: Event[];
  maxLossPct: number | null;
  unreachable: number;
}

export interface OriginChange {
  at: string;
  prefix: string;
  origins: { asn: number; peerShare: number }[];
}

export interface TimelineModel {
  lanes: Lane[];
  /** P1, P2, ... per distinct AS path hash, shared by every lane of the region. */
  labels: Map<string, { label: string; index: number }>;
  bgpEvents: Event[];
  originChanges: OriginChange[];
  prefixes: string[];
  originAsns: number[];
  /** Latest path change of the selected pair, for the two-click path from the mesh. */
  selectedShift: Event | null;
}

export const PATH_EVENT_TYPES: EventType[] = ['AS_PATH_SHIFT', 'IP_PATH_SHIFT'];

export function buildModel(
  data: api.TimelineResponse,
  names: { sources: Map<string, Source>; targets: Map<string, Target> },
  selected: { sourceId?: string | undefined; targetId?: string | undefined },
): TimelineModel {
  const labels = pathLabels(data.sourceLanes.flatMap((l) => l.points.filter((p) => p.status === 'ok').map((p) => p.asHash)));
  const lanes: Lane[] = data.sourceLanes.map((l) => {
    const key = `${l.sourceId}|${l.targetId}`;
    const s = names.sources.get(l.sourceId);
    const t = names.targets.get(l.targetId);
    const points = [...l.points].sort((a, b) => byTime(a.t, b.t));
    const segments: PathSegment[] = [];
    for (const p of points) {
      if (p.status !== 'ok' || p.reached === false) continue;
      const last = segments[segments.length - 1];
      if (last && last.asHash === p.asHash) {
        last.end = p.t;
        last.samples++;
      } else {
        if (last) last.end = p.t;
        const lab = p.asHash ? labels.get(p.asHash) : undefined;
        segments.push({ asHash: p.asHash, label: lab?.label ?? 'unknown path', colorIndex: lab?.index ?? -1, start: p.t, end: p.t, samples: 1 });
      }
    }
    const merged = mergeAlternating(segments);
    const usable = points.filter((p) => p.status === 'ok');
    const losses = usable.map((p) => p.lossPct).filter((x): x is number => x !== null);
    return {
      key,
      sourceId: l.sourceId,
      targetId: l.targetId,
      title: `${s ? [s.metro, s.networkName].filter(Boolean).join(' \u00b7 ') : l.sourceId} \u2192 ${t ? (t.label ?? t.host) : l.targetId}`,
      selected: l.sourceId === selected.sourceId && (selected.targetId === undefined || l.targetId === selected.targetId),
      points,
      segments: merged,
      gaps: l.gaps,
      events: data.events.filter((e) => e.sourceId === l.sourceId && e.targetId === l.targetId).sort((a, b) => byTime(a.occurredAt, b.occurredAt)),
      maxLossPct: losses.length ? Math.max(...losses) : null,
      unreachable: usable.filter((p) => p.reached === false).length,
    };
  });
  // The selected pair first, then by title.
  lanes.sort((a, b) => Number(b.selected) - Number(a.selected) || a.title.localeCompare(b.title));

  const states = [...data.bgpLane.states].sort((a, b) => byTime(a.polledAt, b.polledAt));
  const originChanges: OriginChange[] = [];
  const lastSig = new Map<string, string>();
  for (const s of states) {
    const sig = JSON.stringify(s.origins.map((o) => [o.asn, o.peerShare]));
    if (lastSig.get(s.prefix) !== sig) originChanges.push({ at: s.polledAt, prefix: s.prefix, origins: s.origins });
    lastSig.set(s.prefix, sig);
  }
  const selectedLane = lanes.find((l) => l.selected);
  const shifts = (selectedLane?.events ?? []).filter((e) => PATH_EVENT_TYPES.includes(e.type));
  return {
    lanes,
    labels,
    bgpEvents: data.events.filter((e) => e.sourceId === null).sort((a, b) => byTime(a.occurredAt, b.occurredAt)),
    originChanges,
    prefixes: [...new Set(states.map((s) => s.prefix))].sort(),
    originAsns: [...new Set(states.flatMap((s) => s.origins.map((o) => o.asn)))].sort((a, b) => a - b),
    selectedShift: shifts[shifts.length - 1] ?? null,
  };
}

/** Fewest alternating segments that count as load balancing rather than real path changes. */
export const MIN_ALTERNATING_SEGMENTS = 4;
/**
 * Longest segment (in samples) that can be part of a load-balanced run. A path held for longer
 * is a real route, so a long stretch on A, a brief flicker, then a long stretch on B (the
 * migration flip itself) is never folded away. A display rule, not a detector threshold.
 */
export const MAX_ALTERNATING_SAMPLES = 2;

/**
 * Collapses runs where a lane flips between the same two paths sample by sample (A B A B…, each
 * segment short) into one "load-balanced" segment. Per-sample flapping between two equal-cost
 * paths is ECMP, and drawn as dozens of stripes it hides the changes that matter.
 */
export function mergeAlternating(segments: PathSegment[]): PathSegment[] {
  const short = (s: PathSegment) => s.samples <= MAX_ALTERNATING_SAMPLES;
  const out: PathSegment[] = [];
  let i = 0;
  while (i < segments.length) {
    let j = i;
    if (short(segments[i]!)) {
      j = i + 1;
      while (
        j < segments.length &&
        short(segments[j]!) &&
        segments[j]!.asHash !== segments[j - 1]!.asHash &&
        (j - i < 2 || segments[j]!.asHash === segments[j - 2]!.asHash)
      )
        j++;
    }
    if (j - i >= MIN_ALTERNATING_SEGMENTS) {
      const run = segments.slice(i, j);
      const [a, b] = [run[0]!, run[1]!];
      out.push({
        asHash: a.asHash,
        label: `${a.label}/${b.label}`,
        colorIndex: a.colorIndex,
        start: a.start,
        end: run[run.length - 1]!.end,
        samples: run.reduce((n, x) => n + x.samples, 0),
        balanced: [a.asHash, b.asHash],
      });
      i = j;
    } else {
      out.push(segments[i]!);
      i++;
    }
  }
  return out;
}

/** The last point before `sampleId` in the lane whose path differs, for a before/after comparison. */
export function previousDifferentPath(lane: Lane, sampleId: number): api.TimelinePoint | null {
  const i = lane.points.findIndex((p) => p.sampleId === sampleId);
  if (i <= 0) return null;
  const hash = lane.points[i]!.asHash;
  for (let j = i - 1; j >= 0; j--) {
    const p = lane.points[j]!;
    if (p.status === 'ok' && p.pathId !== null && p.asHash !== hash) return p;
  }
  for (let j = i - 1; j >= 0; j--) if (lane.points[j]!.status === 'ok' && lane.points[j]!.pathId !== null) return lane.points[j]!;
  return null;
}

export const EVENT_LABEL: Record<EventType, string> = {
  AS_PATH_SHIFT: 'AS path shift',
  IP_PATH_SHIFT: 'IP path shift',
  ORIGIN_CHANGE: 'Origin change',
  MOAS: 'Multiple origins',
  LOSS: 'Loss',
  LATENCY: 'Latency',
  UNREACHABLE: 'Unreachable',
  TARGET_CHANGED: 'Target changed',
};

/** Marker shape and short text per event type, so markers differ by more than colour. */
export const EVENT_MARK: Record<EventType, { symbol: string; short: string }> = {
  AS_PATH_SHIFT: { symbol: 'triangle', short: 'AS' },
  IP_PATH_SHIFT: { symbol: 'circle', short: 'IP' },
  ORIGIN_CHANGE: { symbol: 'arrow', short: 'OR' },
  MOAS: { symbol: 'diamond', short: 'MO' },
  LOSS: { symbol: 'diamond', short: 'L' },
  LATENCY: { symbol: 'pin', short: 'RTT' },
  UNREACHABLE: { symbol: 'rect', short: 'U' },
  TARGET_CHANGED: { symbol: 'roundRect', short: 'T' },
};
