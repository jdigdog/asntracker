import type { CollectRequested } from '@routemon/contracts';

/**
 * Deterministic identifiers. A message delivered twice maps to the same measurement id, and a
 * measurement maps to the same sample rows, so re-delivery never duplicates work.
 */

const MAX_ID = 200;

/** 64-bit FNV-1a, hex. Only used to shorten over-long ids. */
function fnv1a64(text: string): string {
  let h = 0xcbf29ce484222325n;
  const bytes = new TextEncoder().encode(text);
  for (const b of bytes) {
    h ^= BigInt(b);
    h = (h * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return h.toString(16).padStart(16, '0');
}

/** Keeps ids within the contract's 200-character limit without losing uniqueness. */
export function boundedId(id: string): string {
  return id.length <= MAX_ID ? id : `${id.slice(0, MAX_ID - 18)}~${fnv1a64(id)}`;
}

/** Floors to the minute, as an ISO timestamp. */
export const minuteIso = (at: Date) => new Date(Math.floor(at.getTime() / 60_000) * 60_000).toISOString();

export const createMessageId = (tickIso: string, targetId: string) => boundedId(`collect:create:${tickIso}:${targetId}`);

export const fetchMessageId = (measurementId: string, attempt: number) => boundedId(`collect:fetch:${attempt}:${measurementId}`);

export const sampleMessageId = (sampleId: number) => `sample:${sampleId}`;

/** One measurement per target per scheduled round (or per admin request). */
export function measurementId(message: Pick<CollectRequested, 'emittedAt' | 'requestId' | 'id'>, targetId: string): string {
  const round = message.requestId ? `req:${message.requestId}` : message.emittedAt;
  return boundedId(`m:${round}:${targetId}`);
}

/** Raw-store safe form of an id. */
export const storageSafe = (id: string) => id.replace(/[^A-Za-z0-9._-]+/g, '_');

const DEFERRAL = /^rl(\d+):/;

/** How many times a create request was already deferred for rate limiting (from its id). */
export const deferralCount = (messageId: string) => Number(DEFERRAL.exec(messageId)?.[1] ?? 0);

/**
 * Id of a create request deferred for the n-th time. A new id per deferral, so the deferral
 * count travels with the message; the measurement id does not depend on it.
 */
export const deferredMessageId = (messageId: string, n: number) => boundedId(`rl${n}:${messageId.replace(DEFERRAL, '')}`);
