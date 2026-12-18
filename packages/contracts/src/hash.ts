import type { Asn } from './common';
import type { Hop } from './domain/path';

/**
 * Canonical path hashing, shared by the module that stores paths and the module that
 * detects path changes. Changing either definition is a breaking contract change.
 */

const UNANSWERED = '*';

/** The hop IP sequence in TTL order, with '*' for unanswered hops. */
export function ipSequence(hops: readonly Hop[]): string[] {
  return [...hops].sort((a, b) => a.ttl - b.ttl).map((h) => (h.answered && h.address ? h.address : UNANSWERED));
}

/**
 * The collapsed ASN sequence: hops in TTL order, skipping unanswered hops and hops with no
 * ASN, with consecutive repeats collapsed.
 */
export function collapsedAsPath(hops: readonly Hop[]): Asn[] {
  const out: Asn[] = [];
  for (const h of [...hops].sort((a, b) => a.ttl - b.ttl)) {
    if (!h.answered || h.asn === null) continue;
    if (out[out.length - 1] !== h.asn) out.push(h.asn);
  }
  return out;
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)]
    .slice(0, 16)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/** ip_hash: first 128 bits of SHA-256 over 'ip:' + the IP sequence joined by '>'. */
export function ipHash(hops: readonly Hop[]): Promise<string> {
  return sha256Hex('ip:' + ipSequence(hops).join('>'));
}

/**
 * as_hash: first 128 bits of SHA-256 over 'as:' + the collapsed ASN sequence joined by '>'.
 * Returns null when no answered hop has a known ASN.
 */
export async function asHash(hops: readonly Hop[]): Promise<string | null> {
  const seq = collapsedAsPath(hops);
  return seq.length === 0 ? null : sha256Hex('as:' + seq.join('>'));
}
