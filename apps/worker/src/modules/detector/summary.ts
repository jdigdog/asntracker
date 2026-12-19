import {
  BGP_EVENT_TYPES,
  IMPACT_EVENT_TYPES,
  type AffectedSource,
  type Asn,
  type BgpState,
  type Event,
  type EventType,
  type Incident,
  type IncidentSummary,
  type Region,
  type Sample,
  type Settings,
  type Source,
} from '@routemon/contracts';
import { MINUTE_MS, isoSeconds, ms } from './time';

/**
 * Pure incident arithmetic: grouping order, anchors and the closing summary. incidents.ts loads
 * the rows and writes the results.
 */

const isBgp = (t: EventType) => (BGP_EVENT_TYPES as readonly EventType[]).includes(t);
const isImpact = (t: EventType) => (IMPACT_EVENT_TYPES as readonly EventType[]).includes(t);

/** Same-instant order: ORIGIN_CHANGE, MOAS, then data-plane events. */
const TYPE_ORDER: readonly EventType[] = ['ORIGIN_CHANGE', 'MOAS', 'AS_PATH_SHIFT', 'IP_PATH_SHIFT', 'LOSS', 'LATENCY', 'UNREACHABLE', 'TARGET_CHANGED'];

export function compareEvents(a: Pick<Event, 'occurredAt' | 'type' | 'id'>, b: Pick<Event, 'occurredAt' | 'type' | 'id'>): number {
  return ms(a.occurredAt) - ms(b.occurredAt) || TYPE_ORDER.indexOf(a.type) - TYPE_ORDER.indexOf(b.type) || a.id.localeCompare(b.id);
}

/**
 * The anchor: the first BGP event (ORIGIN_CHANGE before MOAS at the same instant), else the
 * first event.
 */
export function chooseAnchor<E extends Pick<Event, 'occurredAt' | 'type' | 'id'>>(events: readonly E[]): E | null {
  const sorted = [...events].sort(compareEvents);
  return sorted.find((e) => isBgp(e.type)) ?? sorted[0] ?? null;
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** A sample is healthy when reached and within the thresholds recorded on the impact event. */
export function healthy(s: Sample, lossThresholdPct: number | null, rttThresholdMs: number | null): boolean {
  if (s.status !== 'ok' || s.reached !== true) return false;
  if (lossThresholdPct !== null && s.lossPct !== null && s.lossPct > lossThresholdPct) return false;
  if (rttThresholdMs !== null && s.rttAvgMs !== null && s.rttAvgMs > rttThresholdMs) return false;
  return true;
}

/**
 * Minutes a pair spent degraded: from the first degraded sample to the next healthy sample,
 * summed when the pair degrades again later in the incident. A pair still degraded at the end
 * counts until `endMs`. Probe failures are neither healthy nor degraded and are skipped.
 */
export function degradedMinutes(
  samples: readonly Sample[],
  startMs: number,
  endMs: number,
  thresholds: { lossThresholdPct: number | null; rttThresholdMs: number | null },
): number {
  let total = 0;
  let since: number | null = null;
  for (const s of [...samples].sort((a, b) => ms(a.measuredAt) - ms(b.measuredAt))) {
    const t = ms(s.measuredAt);
    if (t < startMs || t > endMs || s.status !== 'ok') continue;
    const ok = healthy(s, thresholds.lossThresholdPct, thresholds.rttThresholdMs);
    if (!ok && since === null) since = t;
    else if (ok && since !== null) {
      total += t - since;
      since = null;
    }
  }
  if (since !== null) total += endMs - since;
  return Math.round((total / MINUTE_MS) * 1000) / 1000;
}

export interface SummaryFacts {
  incident: Pick<Incident, 'id' | 'campaignId'>;
  region: Pick<Region, 'id' | 'name' | 'asn' | 'windowStart' | 'windowEnd'>;
  events: readonly Event[];
  prefixes: readonly string[];
  /** Per prefix, the last state before openedAt. */
  statesBefore: readonly BgpState[];
  /** Per prefix, the last state at or before closedAt. */
  statesAfter: readonly BgpState[];
  campaignAsnFirstSeenAt: string | null;
  sources: readonly Pick<Source, 'id' | 'metro'>[];
  /** Samples of the region's affected pairs from the first impact event to closedAt. */
  samples: readonly Sample[];
}

/** openedAt (first event) and closedAt (last event + close_quiet_minutes). */
export function incidentSpan(events: readonly Pick<Event, 'occurredAt' | 'type' | 'id'>[], settings: Pick<Settings, 'detect.incident.close_quiet_minutes'>) {
  const sorted = [...events].sort(compareEvents);
  const first = sorted[0];
  const last = sorted.reduce((m, e) => Math.max(m, ms(e.occurredAt)), -Infinity);
  if (!first) throw new Error('incident has no events');
  const closedMs = last + settings['detect.incident.close_quiet_minutes'] * MINUTE_MS;
  return { openedAt: first.occurredAt, openedMs: ms(first.occurredAt), lastMs: last, closedAt: isoSeconds(closedMs), closedMs };
}

const originSet = (states: readonly BgpState[]): Asn[] => [...new Set(states.flatMap((s) => s.origins.map((o) => o.asn)))].sort((a, b) => a - b);

/** Mean share of peers that see the region ASN as origin (0 when absent); null without states. */
function regionShare(states: readonly BgpState[], asn: Asn): number | null {
  if (states.length === 0) return null;
  const shares = states.map((s) => s.origins.find((o) => o.asn === asn)?.peerShare ?? 0);
  return Math.round((shares.reduce((a, b) => a + b, 0) / shares.length) * 1e6) / 1e6;
}

export function buildSummary(facts: SummaryFacts, settings: Pick<Settings, 'detect.incident.close_quiet_minutes'>): IncidentSummary {
  const events = [...facts.events].sort(compareEvents);
  const span = incidentSpan(events, settings);
  const anchor = chooseAnchor(events);

  const lossOf = (e: Event) => num(e.detail['lossPct']);
  const peak = (es: readonly Event[]) => es.reduce((m, e) => Math.max(m, lossOf(e) ?? 0), 0);

  const metro = new Map(facts.sources.map((s) => [s.id, s.metro]));
  const bySource = new Map<string, Event[]>();
  for (const e of events) if (e.sourceId !== null) bySource.set(e.sourceId, [...(bySource.get(e.sourceId) ?? []), e]);

  const sourcesAffected: AffectedSource[] = [...bySource.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([sourceId, es]) => {
      // Per target: degraded time from the first impact event of that pair; the source's
      // duration is the longest of its pairs.
      const byTarget = new Map<string, Event[]>();
      for (const e of es.filter((x) => isImpact(x.type) && x.targetId !== null)) {
        byTarget.set(e.targetId!, [...(byTarget.get(e.targetId!) ?? []), e]);
      }
      let duration = 0;
      for (const [targetId, impact] of byTarget) {
        const first = impact[0]!;
        const pairSamples = facts.samples.filter((s) => s.sourceId === sourceId && s.targetId === targetId);
        duration = Math.max(
          duration,
          degradedMinutes(pairSamples, ms(first.occurredAt), span.closedMs, {
            lossThresholdPct: num(first.detail['lossThresholdPct']),
            rttThresholdMs: num(first.detail['rttThresholdMs']),
          }),
        );
      }
      return {
        sourceId,
        metro: metro.get(sourceId) ?? sourceId,
        eventTypes: [...new Set(es.map((e) => e.type))].sort(),
        peakLossPct: peak(es),
        durationMinutes: duration,
      };
    });

  const eventCounts: Partial<Record<EventType, number>> = {};
  for (const e of events) eventCounts[e.type] = (eventCounts[e.type] ?? 0) + 1;

  const prefixes = [...new Set([...facts.prefixes, ...events.flatMap((e) => (e.prefix ? [e.prefix] : []))])].sort();

  return {
    incidentId: facts.incident.id,
    campaignId: facts.incident.campaignId,
    region: { id: facts.region.id, name: facts.region.name, asn: facts.region.asn },
    window: { start: facts.region.windowStart, end: facts.region.windowEnd },
    openedAt: span.openedAt,
    closedAt: span.closedAt,
    durationMinutes: (span.closedMs - span.openedMs) / MINUTE_MS,
    anchorEventId: anchor?.id ?? null,
    prefixes,
    originsBefore: originSet(facts.statesBefore),
    originsAfter: originSet(facts.statesAfter),
    campaignAsnFirstSeenAt: facts.campaignAsnFirstSeenAt,
    visibility: {
      peerShareBefore: regionShare(facts.statesBefore, facts.region.asn),
      peerShareAfter: regionShare(facts.statesAfter, facts.region.asn),
    },
    sourcesAffected,
    peakLossPct: peak(events),
    eventCounts,
    impactObserved: events.some((e) => isImpact(e.type)),
  };
}
