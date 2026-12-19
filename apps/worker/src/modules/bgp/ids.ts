/**
 * Deterministic identifiers, so a re-delivered message or a repeated tick never duplicates work.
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
export const boundedId = (id: string) => (id.length <= MAX_ID ? id : `${id.slice(0, MAX_ID - 18)}~${fnv1a64(id)}`);

/** Floors to the minute. */
export const minuteFloor = (at: Date) => new Date(Math.floor(at.getTime() / 60_000) * 60_000);

/** One message per stored state row. */
export const stateMessageId = (stateId: number) => `bgp:state:${stateId}`;

/** One message per stored batch of update rows (row ids are never reused). */
export const updatesMessageId = (campaignId: string, ids: readonly number[]) =>
  boundedId(`bgp:updates:${campaignId}:${Math.min(...ids)}-${Math.max(...ids)}:${ids.length}`);

/** Raw-store safe form of an id. */
export const storageSafe = (id: string) => id.replace(/[^A-Za-z0-9._-]+/g, '_');
