/**
 * IPv4 and IPv6 prefix arithmetic shared by modules (copied from the bgp module's cidr.ts so
 * other modules need not import it). No network access, no dependencies.
 */

export interface ParsedPrefix {
  v: 4 | 6;
  bits: bigint;
  len: number;
}

function v4(addr: string): bigint | null {
  const parts = addr.split('.');
  if (parts.length !== 4) return null;
  let bits = 0n;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p) || Number(p) > 255) return null;
    bits = (bits << 8n) | BigInt(p);
  }
  return bits;
}

function v6(addr: string): bigint | null {
  // Embedded IPv4 tail (::ffff:192.0.2.1).
  const lastColon = addr.lastIndexOf(':');
  const tail4 = addr.slice(lastColon + 1);
  if (tail4.includes('.')) {
    const b = v4(tail4);
    if (b === null) return null;
    addr = `${addr.slice(0, lastColon + 1)}${(b >> 16n).toString(16)}:${(b & 0xffffn).toString(16)}`;
  }
  const halves = addr.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - tail.length;
  if ((halves.length === 1 && missing !== 0) || missing < 0) return null;
  const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill('0'), ...tail];
  let bits = 0n;
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/i.test(g)) return null;
    bits = (bits << 16n) | BigInt(parseInt(g, 16));
  }
  return bits;
}

/** An address as a host prefix (/32 or /128), or a CIDR prefix. Null when unparseable. */
export function parsePrefixText(text: string): ParsedPrefix | null {
  const [addr, lenText, extra] = text.trim().split('/');
  if (!addr || extra !== undefined) return null;
  const isV6 = addr.includes(':');
  const bits = isV6 ? v6(addr) : v4(addr);
  if (bits === null) return null;
  const width = isV6 ? 128 : 32;
  if (lenText === undefined) return { v: isV6 ? 6 : 4, bits, len: width };
  if (!/^\d{1,3}$/.test(lenText) || Number(lenText) > width) return null;
  return { v: isV6 ? 6 : 4, bits, len: Number(lenText) };
}

/** True when `inner` (a prefix or an address) is equal to or inside `outer`. */
export function cidrWithin(inner: string, outer: string): boolean {
  const a = parsePrefixText(inner);
  const b = parsePrefixText(outer);
  if (!a || !b || a.v !== b.v || a.len < b.len) return false;
  const shift = BigInt((a.v === 4 ? 32 : 128) - b.len);
  return a.bits >> shift === b.bits >> shift;
}

export const isIpAddress = (text: string): boolean => {
  const p = parsePrefixText(text);
  return p !== null && !text.includes('/');
};

/** Prefix length, or -1 when unparseable. */
export const cidrLength = (text: string): number => parsePrefixText(text)?.len ?? -1;
