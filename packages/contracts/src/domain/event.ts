import { z } from 'zod';
import { Cidr, Id, IsoTimestamp, Json } from '../common';

export const EventType = z
  .enum([
    'AS_PATH_SHIFT',
    'IP_PATH_SHIFT',
    'ORIGIN_CHANGE',
    'MOAS',
    'LOSS',
    'LATENCY',
    'UNREACHABLE',
    /** Timeline marker written when an admin edits a target's host, protocol or port. */
    'TARGET_CHANGED',
  ])
  .meta({ id: 'EventType' });
export type EventType = z.infer<typeof EventType>;

/** Event types produced by detector rules (everything except markers). */
export const DETECTOR_EVENT_TYPES = [
  'AS_PATH_SHIFT',
  'IP_PATH_SHIFT',
  'ORIGIN_CHANGE',
  'MOAS',
  'LOSS',
  'LATENCY',
  'UNREACHABLE',
] as const satisfies readonly EventType[];
export type DetectorEventType = (typeof DETECTOR_EVENT_TYPES)[number];

export const Severity = z.enum(['info', 'low', 'medium', 'high']).meta({ id: 'Severity' });
export type Severity = z.infer<typeof Severity>;

/**
 * Severity of each event type. Detector rules use this table; changing it is a contract change.
 */
export const EVENT_SEVERITY: Record<EventType, Severity> = {
  ORIGIN_CHANGE: 'high',
  UNREACHABLE: 'high',
  MOAS: 'medium',
  AS_PATH_SHIFT: 'medium',
  LOSS: 'medium',
  IP_PATH_SHIFT: 'low',
  LATENCY: 'low',
  TARGET_CHANGED: 'info',
};

/** Event types that come from the control plane. Incidents anchor on these. */
export const BGP_EVENT_TYPES = ['ORIGIN_CHANGE', 'MOAS'] as const satisfies readonly EventType[];

/** Event types that show user-visible impact on the data plane. */
export const IMPACT_EVENT_TYPES = ['LOSS', 'LATENCY', 'UNREACHABLE'] as const satisfies readonly EventType[];

export const EventRef = z
  .object({
    kind: z.enum(['path', 'sample', 'bgp_state', 'bgp_update', 'baseline', 'target']),
    id: z.union([z.string(), z.number()]),
  })
  .meta({ id: 'EventRef' });
export type EventRef = z.infer<typeof EventRef>;

export const Event = z
  .object({
    /** Deterministic (rule + subject + time) so reprocessing never duplicates. */
    id: Id,
    campaignId: Id,
    type: EventType,
    severity: Severity,
    regionId: Id.nullable(),
    sourceId: Id.nullable(),
    targetId: Id.nullable(),
    prefix: Cidr.nullable(),
    occurredAt: IsoTimestamp,
    detectedAt: IsoTimestamp,
    before: EventRef.nullable(),
    after: EventRef.nullable(),
    /** Rule-specific facts, e.g. { lossPct, thresholdPct } or { originsBefore, originsAfter }. */
    detail: z.record(z.string(), Json),
    incidentId: Id.nullable(),
    ruleVersion: z.number().int().min(0),
  })
  .meta({ id: 'Event' });
export type Event = z.infer<typeof Event>;

/** What a Detector returns; the consumer fills in ids, campaign and timestamps. */
export type EventDraft = Omit<Event, 'id' | 'campaignId' | 'detectedAt' | 'incidentId'>;
