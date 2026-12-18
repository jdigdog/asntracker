import { z } from 'zod';
import { Asn, Cidr, Id, IsoTimestamp } from '../common';
import { EventType } from './event';

export const AffectedSource = z
  .object({
    sourceId: Id,
    metro: z.string(),
    eventTypes: z.array(EventType),
    peakLossPct: z.number().min(0).max(100).nullable(),
    durationMinutes: z.number().min(0),
  })
  .meta({ id: 'AffectedSource' });
export type AffectedSource = z.infer<typeof AffectedSource>;

/**
 * Structured incident summary. Emitted with incident.closed and the only input the
 * narrator receives, so it must carry every fact a narrative may mention.
 */
export const IncidentSummary = z
  .object({
    incidentId: Id,
    campaignId: Id,
    region: z.object({ id: Id, name: z.string(), asn: Asn }),
    window: z.object({ start: IsoTimestamp, end: IsoTimestamp }).nullable(),
    openedAt: IsoTimestamp,
    closedAt: IsoTimestamp,
    durationMinutes: z.number().min(0),
    anchorEventId: Id.nullable(),
    prefixes: z.array(Cidr),
    originsBefore: z.array(Asn),
    originsAfter: z.array(Asn),
    campaignAsnFirstSeenAt: IsoTimestamp.nullable(),
    visibility: z.object({
      peerShareBefore: z.number().min(0).max(1).nullable(),
      peerShareAfter: z.number().min(0).max(1).nullable(),
    }),
    sourcesAffected: z.array(AffectedSource),
    peakLossPct: z.number().min(0).max(100).nullable(),
    eventCounts: z.partialRecord(EventType, z.number().int().min(0)),
    /** False when no data-plane event (loss, latency, unreachable) was observed. */
    impactObserved: z.boolean(),
  })
  .meta({ id: 'IncidentSummary' });
export type IncidentSummary = z.infer<typeof IncidentSummary>;

export const IncidentStatus = z.enum(['open', 'closed']).meta({ id: 'IncidentStatus' });
export type IncidentStatus = z.infer<typeof IncidentStatus>;

export const NarrativeStatus = z.enum(['none', 'generated', 'template', 'failed']).meta({ id: 'NarrativeStatus' });
export type NarrativeStatus = z.infer<typeof NarrativeStatus>;

export const Incident = z
  .object({
    id: Id,
    campaignId: Id,
    regionId: Id,
    status: IncidentStatus,
    openedAt: IsoTimestamp,
    closedAt: IsoTimestamp.nullable(),
    anchorEventId: Id.nullable(),
    summary: IncidentSummary.nullable(),
    narrative: z.string().nullable(),
    narrativeStatus: NarrativeStatus,
    /** Exact JSON sent to the narrator, for traceability. */
    narrativeInput: IncidentSummary.nullable(),
    narrativeModel: z.string().nullable(),
    promptVersion: z.string().nullable(),
  })
  .meta({ id: 'Incident' });
export type Incident = z.infer<typeof Incident>;
