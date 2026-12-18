import type { Event, EventType } from '@routemon/contracts';
import { describe, expect, it } from 'vitest';
import { buildSummary, chooseAnchor, degradedMinutes, incidentSpan } from './summary';
import { REGION, SOURCE, TARGET, TEST_SETTINGS, bgpState, offline, sample, unreachedSample } from './testing';

let n = 0;
function ev(type: EventType, occurredAt: string, extra: Partial<Event> = {}): Event {
  n += 1;
  return {
    id: `e${n}`,
    campaignId: 'test',
    type,
    severity: 'medium',
    regionId: REGION,
    sourceId: null,
    targetId: null,
    prefix: null,
    occurredAt,
    detectedAt: occurredAt,
    before: null,
    after: null,
    detail: {},
    incidentId: 'inc',
    ruleVersion: 1,
    ...extra,
  };
}
const dp = (type: EventType, at: string, detail: Event['detail'] = {}, sourceId = SOURCE) =>
  ev(type, at, { sourceId, targetId: TARGET, detail: { lossThresholdPct: 2, rttThresholdMs: 12, lossPct: 0, ...detail } });

describe('anchor', () => {
  it('is the first BGP event, ORIGIN_CHANGE before MOAS at the same instant, else the first event', () => {
    const moas = ev('MOAS', '2027-01-09T17:03:00Z', { id: 'a-moas' });
    const oc = ev('ORIGIN_CHANGE', '2027-01-09T17:03:00Z', { id: 'z-oc' });
    const loss = dp('LOSS', '2027-01-09T17:02:00Z');
    expect(chooseAnchor([moas, loss, oc])!.id).toBe('z-oc');
    expect(chooseAnchor([dp('UNREACHABLE', '2027-01-09T17:40:30Z'), loss])!.id).toBe(loss.id);
    expect(chooseAnchor([])).toBeNull();
  });
});

describe('span', () => {
  it('opens at the first event and closes close_quiet_minutes after the last', () => {
    const s = incidentSpan([ev('MOAS', '2027-01-09T17:03:00Z'), dp('LOSS', '2027-01-09T17:06:30Z')], TEST_SETTINGS);
    expect(s.openedAt).toBe('2027-01-09T17:03:00Z');
    expect(s.closedAt).toBe('2027-01-09T17:16:30Z');
  });
});

describe('degradedMinutes', () => {
  const at = (m: number) => `2027-01-09T17:${String(m).padStart(2, '0')}:30Z`;
  const t = (m: number) => Date.parse(at(m));
  const th = { lossThresholdPct: 2, rttThresholdMs: 12 };

  it('runs from the first degraded sample to the next healthy one', () => {
    const s = [sample({ measuredAt: at(4), lossPct: 33.3 }), sample({ measuredAt: at(6), lossPct: 33.3 }), sample({ measuredAt: at(8) }), sample({ measuredAt: at(10) })];
    expect(degradedMinutes(s, t(4), t(20), th)).toBe(4);
  });

  it('sums repeated runs, skips probe failures and counts to the end when never healthy again', () => {
    const s = [unreachedSample({ measuredAt: at(0) }), offline({ measuredAt: at(2) }), sample({ measuredAt: at(4) }), sample({ measuredAt: at(6), rttAvgMs: 30 }), sample({ measuredAt: at(8) })];
    expect(degradedMinutes(s, t(0), t(20), th)).toBe(6);
    expect(degradedMinutes([unreachedSample({ measuredAt: at(0) })], t(0), t(10), th)).toBe(10);
  });

  it('is 0 when no sample was degraded', () => {
    expect(degradedMinutes([sample({ measuredAt: at(0) })], t(0), t(10), th)).toBe(0);
  });
});

describe('buildSummary', () => {
  const region = { id: REGION, name: 'Region A', asn: 64500, windowStart: '2027-01-09T17:00:00Z', windowEnd: '2027-01-09T19:00:00Z' };
  const base = {
    incident: { id: 'inc', campaignId: 'test' },
    region,
    prefixes: ['192.0.2.0/24'],
    statesBefore: [bgpState([{ asn: 64496, peerShare: 1 }])],
    statesAfter: [bgpState([{ asn: 64500, peerShare: 0.75 }, { asn: 64496, peerShare: 0.25 }])],
    campaignAsnFirstSeenAt: '2027-01-09T17:03:00Z',
    sources: [
      { id: SOURCE, metro: 'Metro A' },
      { id: 'test:src:metro-b', metro: 'Metro B' },
    ],
    samples: [],
  };

  it('carries every fact: origins, visibility, sources, peak loss, counts and impact', () => {
    const events = [
      ev('ORIGIN_CHANGE', '2027-01-09T17:03:00Z', { prefix: '192.0.2.0/24' }),
      dp('AS_PATH_SHIFT', '2027-01-09T17:04:30Z', {}, 'test:src:metro-b'),
      dp('LOSS', '2027-01-09T17:04:30Z', { lossPct: 33.3 }),
      dp('AS_PATH_SHIFT', '2027-01-09T17:04:30Z'),
    ];
    const samples = [sample({ measuredAt: '2027-01-09T17:04:30Z', lossPct: 33.3 }), sample({ measuredAt: '2027-01-09T17:06:30Z' })];
    const s = buildSummary({ ...base, events, samples }, TEST_SETTINGS);
    expect(s).toMatchObject({
      openedAt: '2027-01-09T17:03:00Z',
      closedAt: '2027-01-09T17:14:30Z',
      durationMinutes: 11.5,
      anchorEventId: events[0]!.id,
      originsBefore: [64496],
      originsAfter: [64496, 64500],
      visibility: { peerShareBefore: 0, peerShareAfter: 0.75 },
      peakLossPct: 33.3,
      eventCounts: { ORIGIN_CHANGE: 1, AS_PATH_SHIFT: 2, LOSS: 1 },
      impactObserved: true,
      window: { start: region.windowStart, end: region.windowEnd },
    });
    expect(s.sourcesAffected).toEqual([
      { sourceId: SOURCE, metro: 'Metro A', eventTypes: ['AS_PATH_SHIFT', 'LOSS'], peakLossPct: 33.3, durationMinutes: 2 },
      { sourceId: 'test:src:metro-b', metro: 'Metro B', eventTypes: ['AS_PATH_SHIFT'], peakLossPct: 0, durationMinutes: 0 },
    ]);
  });

  it('reports no impact and null visibility without data-plane events or BGP states', () => {
    const s = buildSummary({ ...base, statesBefore: [], statesAfter: [], events: [ev('MOAS', '2027-01-09T17:03:00Z')] }, TEST_SETTINGS);
    expect(s.impactObserved).toBe(false);
    expect(s.peakLossPct).toBe(0);
    expect(s.visibility).toEqual({ peerShareBefore: null, peerShareAfter: null });
    expect(s.sourcesAffected).toEqual([]);
  });
});
