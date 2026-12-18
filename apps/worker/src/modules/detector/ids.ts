import type { EventDraft } from '@routemon/contracts';

/**
 * Deterministic identifiers. Reprocessing a message maps to the same event, incident and
 * message ids, so a repeated delivery never writes a second row or a second message.
 */

const MAX_ID = 200;

/** 64-bit FNV-1a, hex. Only used to shorten over-long ids. */
function fnv1a64(text: string): string {
  let h = 0xcbf29ce484222325n;
  for (const b of new TextEncoder().encode(text)) {
    h ^= BigInt(b);
    h = (h * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return h.toString(16).padStart(16, '0');
}

/** Keeps ids within the contract's 200-character limit without losing uniqueness. */
export function boundedId(id: string): string {
  return id.length <= MAX_ID ? id : `${id.slice(0, MAX_ID - 18)}~${fnv1a64(id)}`;
}

/** What an event id is derived from besides the draft itself. */
export interface EventSubject {
  /** Baseline epoch of the sample's target, for path-shift ids. */
  epoch: number | null;
  /** Sample row id, for data-plane events. */
  sampleId: number | null;
  /** BGP state row id, for control-plane events. */
  bgpStateId: number | null;
}

/**
 * Event id = rule + subject + time.
 * - Path shifts are onset events: one per pair, epoch and new path, so the id is keyed on the
 *   path hash instead of the sample. A later sample on the same path maps to the same id.
 * - Other data-plane events: one per sample.
 * - Control-plane events: one per prefix and poll.
 */
export function eventId(draft: EventDraft, subject: EventSubject): string {
  const pair = `${draft.sourceId ?? '-'}|${draft.targetId ?? '-'}`;
  switch (draft.type) {
    case 'AS_PATH_SHIFT':
      return pathShiftEventId('AS_PATH_SHIFT', draft.sourceId, draft.targetId, subject.epoch ?? 0, String(draft.detail['asHash']));
    case 'IP_PATH_SHIFT':
      return pathShiftEventId('IP_PATH_SHIFT', draft.sourceId, draft.targetId, subject.epoch ?? 0, String(draft.detail['ipHash']));
    case 'ORIGIN_CHANGE':
    case 'MOAS':
      return boundedId(`ev:${draft.type}:${draft.prefix ?? '-'}:${draft.occurredAt}:s${subject.bgpStateId ?? '-'}`);
    default:
      return boundedId(`ev:${draft.type}:${pair}:${draft.occurredAt}:s${subject.sampleId ?? '-'}`);
  }
}

/** Id of the path-shift event for a pair, epoch and path hash (as_hash or ip_hash). */
export function pathShiftEventId(
  type: 'AS_PATH_SHIFT' | 'IP_PATH_SHIFT',
  sourceId: string | null,
  targetId: string | null,
  epoch: number,
  hash: string,
): string {
  return boundedId(`ev:${type}:${sourceId ?? '-'}|${targetId ?? '-'}:e${epoch}:${hash}`);
}

/** Stable 32-bit hash (FNV-1a), for spreading work over cron ticks. */
export function stableHash32(text: string): number {
  let h = 0x811c9dc5;
  for (const b of new TextEncoder().encode(text)) {
    h ^= b;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** An incident is named after the event that opened it. */
export const incidentIdFor = (foundingEventId: string) => boundedId(`inc:${foundingEventId}`);

export const openedMessageId = (incidentId: string) => boundedId(`incident.opened:${incidentId}`);
export const closedMessageId = (incidentId: string) => boundedId(`incident.closed:${incidentId}`);
