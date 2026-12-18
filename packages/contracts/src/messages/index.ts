import { z } from 'zod';
import { Cidr, Id, IsoTimestamp, RowId } from '../common';
import { CollectReason } from '../domain/measurement';
import { IncidentSummary } from '../domain/incident';
import { SampleMode } from '../domain/sample';
import { MESSAGE_VERSION } from '../version';

/**
 * Queue messages. Every message carries a `version`; consumers reject versions they do not
 * know. Messages carry references, not payloads, except incident.closed which carries the
 * structured summary (the narrator's only input).
 */
const envelope = <T extends string>(type: T) =>
  z.object({
    type: z.literal(type),
    version: z.literal(MESSAGE_VERSION),
    /** Idempotency key. Consumers must treat a repeated id as already handled. */
    id: Id,
    emittedAt: IsoTimestamp,
    campaignId: Id,
  });

export const CollectRequested = envelope('collect.requested')
  .extend({
    /** create: start measurements. fetch: collect results of pending measurements. */
    stage: z.enum(['create', 'fetch']),
    mode: SampleMode,
    reason: CollectReason,
    targetIds: z.array(Id),
    /** Limit to these sources; omitted means all eligible sources. */
    sourceIds: z.array(Id).optional(),
    /** For stage fetch: the measurement to fetch. */
    measurementId: Id.optional(),
    /** For admin test requests. */
    requestId: Id.optional(),
  })
  .meta({ id: 'CollectRequestedMessage' });
export type CollectRequested = z.infer<typeof CollectRequested>;

export const SampleIngested = envelope('sample.ingested')
  .extend({
    sampleId: RowId,
    targetId: Id,
    sourceId: Id,
    regionId: Id,
    pathId: RowId.nullable(),
  })
  .meta({ id: 'SampleIngestedMessage' });
export type SampleIngested = z.infer<typeof SampleIngested>;

export const BgpIngested = envelope('bgp.ingested')
  .extend({
    kind: z.enum(['state', 'updates']),
    prefix: Cidr.nullable(),
    regionId: Id.nullable(),
    /** For kind state. */
    bgpStateId: RowId.optional(),
    /** For kind updates. */
    updateIds: z.array(RowId).max(1000).optional(),
  })
  .refine((m) => (m.kind === 'state' ? m.bgpStateId !== undefined : (m.updateIds?.length ?? 0) > 0), {
    message: 'state messages need bgpStateId; updates messages need updateIds',
  })
  .meta({ id: 'BgpIngestedMessage' });
export type BgpIngested = z.infer<typeof BgpIngested>;

export const IncidentOpened = envelope('incident.opened')
  .extend({ incidentId: Id, regionId: Id, anchorEventId: Id.nullable() })
  .meta({ id: 'IncidentOpenedMessage' });
export type IncidentOpened = z.infer<typeof IncidentOpened>;

export const IncidentClosed = envelope('incident.closed')
  .extend({ incidentId: Id, regionId: Id, summary: IncidentSummary })
  .meta({ id: 'IncidentClosedMessage' });
export type IncidentClosed = z.infer<typeof IncidentClosed>;

export const QueueMessage = z.union([CollectRequested, SampleIngested, BgpIngested, IncidentOpened, IncidentClosed]);
export type QueueMessage = z.infer<typeof QueueMessage>;

export const MESSAGE_TYPES = [
  'collect.requested',
  'sample.ingested',
  'bgp.ingested',
  'incident.opened',
  'incident.closed',
] as const satisfies readonly QueueMessage['type'][];
export type MessageType = (typeof MESSAGE_TYPES)[number];
export type MessageOf<T extends MessageType> = Extract<QueueMessage, { type: T }>;

const SCHEMAS = {
  'collect.requested': CollectRequested,
  'sample.ingested': SampleIngested,
  'bgp.ingested': BgpIngested,
  'incident.opened': IncidentOpened,
  'incident.closed': IncidentClosed,
} as const;

export const messageSchema = <T extends MessageType>(type: T) => SCHEMAS[type];

/**
 * Queue name stem for a message type. Deployed queue names are
 * `routemon-<stem>-<environment>`, e.g. routemon-sample-ingested-staging.
 */
export const queueStem = (type: MessageType): string => type.replace('.', '-');

/** Message type for a deployed queue name, or null for unknown queues (e.g. the dead-letter queue). */
export function messageTypeForQueue(queueName: string): MessageType | null {
  return MESSAGE_TYPES.find((t) => new RegExp(`(^|-)${queueStem(t)}(-|$)`).test(queueName)) ?? null;
}

export type ParseResult =
  | { ok: true; message: QueueMessage }
  | { ok: false; error: string; type: string | null; version: unknown };

/** Validate an incoming queue body. Unknown types or versions are rejected, never coerced. */
export function parseMessage(body: unknown): ParseResult {
  const head = z.object({ type: z.string(), version: z.unknown() }).safeParse(body);
  if (!head.success) return { ok: false, error: 'not a message envelope', type: null, version: undefined };
  const { type, version } = head.data;
  if (!(MESSAGE_TYPES as readonly string[]).includes(type)) {
    return { ok: false, error: `unknown message type ${type}`, type, version };
  }
  if (version !== MESSAGE_VERSION) {
    return { ok: false, error: `unsupported version ${String(version)} for ${type}`, type, version };
  }
  const parsed = SCHEMAS[type as MessageType].safeParse(body);
  if (!parsed.success) return { ok: false, error: z.prettifyError(parsed.error), type, version };
  return { ok: true, message: parsed.data };
}

/** Build a message with the envelope filled in. */
export function makeMessage<T extends MessageType>(
  type: T,
  fields: Omit<MessageOf<T>, 'type' | 'version'>,
): MessageOf<T> {
  return SCHEMAS[type].parse({ ...fields, type, version: MESSAGE_VERSION }) as MessageOf<T>;
}
