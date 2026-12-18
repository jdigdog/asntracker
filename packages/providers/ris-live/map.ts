import { Cidr, IpAddress, type Asn, type BgpUpdateInput } from '@routemon/contracts';

/**
 * Pure mapping of RIPE RIS Live messages (https://ris-live.ripe.net/manual/) to BgpUpdateInput.
 * One row per prefix per announcement or withdrawal in an UPDATE message:
 *   messageKey = host:id:prefix:kind   (stable across re-deliveries, used for de-duplication)
 *   observedAt = the message's epoch-seconds timestamp, in UTC milliseconds
 *   asPath     = the message's path, AS_SETs flattened; empty for withdrawals
 */

export interface RisMessageData {
  timestamp?: unknown;
  peer?: unknown;
  peer_asn?: unknown;
  id?: unknown;
  host?: unknown;
  type?: unknown;
  path?: unknown;
  announcements?: unknown;
  withdrawals?: unknown;
}

export interface RisEnvelope {
  type?: unknown;
  data?: unknown;
}

export interface ParseContext {
  regionIdForPrefix(prefix: string): string | null;
}

const asAsn = (v: unknown): Asn | null => {
  const n = typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : v;
  return typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= 4294967295 ? n : null;
};

function flatPath(path: unknown): Asn[] {
  if (!Array.isArray(path)) return [];
  const out: Asn[] = [];
  for (const p of path) {
    if (Array.isArray(p)) out.push(...flatPath(p));
    else {
      const a = asAsn(p);
      if (a !== null) out.push(a);
    }
  }
  return out;
}

const isCidr = (p: unknown): p is string => typeof p === 'string' && Cidr.safeParse(p).success;

/** Parses one RIS Live message (already JSON-decoded). Non-UPDATE messages yield no rows. */
export function parseRisMessage(raw: unknown, context: ParseContext): BgpUpdateInput[] {
  const env = raw as RisEnvelope | null;
  if (!env || typeof env !== 'object' || env.type !== 'ris_message') return [];
  const d = env.data as RisMessageData | null;
  if (!d || typeof d !== 'object' || d.type !== 'UPDATE') return [];

  const ts = typeof d.timestamp === 'number' ? d.timestamp : Number(d.timestamp);
  const collector = typeof d.host === 'string' ? d.host : '';
  const peerAsn = asAsn(d.peer_asn);
  if (!Number.isFinite(ts) || collector === '' || peerAsn === null) return [];
  const observedAt = new Date(Math.round(ts * 1000)).toISOString();
  const peerAddress = typeof d.peer === 'string' && IpAddress.safeParse(d.peer).success ? d.peer : null;
  const msgId = typeof d.id === 'string' && d.id !== '' ? d.id : `${ts}-${d.peer ?? ''}`;
  const path = flatPath(d.path);

  const out: BgpUpdateInput[] = [];
  const row = (prefix: string, kind: 'announce' | 'withdraw') =>
    out.push({
      messageKey: `${collector}:${msgId}:${prefix}:${kind}`,
      observedAt,
      collector,
      peerAsn,
      peerAddress,
      prefix,
      kind,
      asPath: kind === 'announce' ? path : [],
      regionId: context.regionIdForPrefix(prefix),
    });

  if (Array.isArray(d.announcements)) {
    for (const a of d.announcements as { prefixes?: unknown }[]) {
      if (!a || !Array.isArray(a.prefixes)) continue;
      for (const p of a.prefixes) if (isCidr(p)) row(p, 'announce');
    }
  }
  if (Array.isArray(d.withdrawals)) for (const p of d.withdrawals) if (isCidr(p)) row(p, 'withdraw');
  return out;
}

/** Subscription messages: one per ASN in path, one per range with more-specifics. */
export function subscribeMessages(filter: { asnsInPath: readonly Asn[]; prefixes: readonly string[] }): string[] {
  const out: string[] = [];
  for (const asn of [...new Set(filter.asnsInPath)].sort((a, b) => a - b)) {
    out.push(JSON.stringify({ type: 'ris_subscribe', data: { type: 'UPDATE', path: String(asn) } }));
  }
  for (const prefix of [...new Set(filter.prefixes)].sort()) {
    out.push(JSON.stringify({ type: 'ris_subscribe', data: { type: 'UPDATE', prefix, moreSpecific: true, lessSpecific: false } }));
  }
  return out;
}
