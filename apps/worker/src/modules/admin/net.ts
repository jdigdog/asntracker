import { IpAddress, type PublishedRange } from '@routemon/contracts';
import type { RequestSettings } from './http';

/**
 * Address checks for admin validators: CIDR membership and hostname resolution.
 *
 * Resolution goes through a HostResolver. The default asks the DNS-over-HTTPS JSON endpoint named
 * in the settings key admin.resolver.doh_url (data, not code: no hostname is hard-coded here),
 * with a timeout. Without that setting, hostnames cannot be resolved and only IP-literal targets
 * can be added. Tests inject a resolver and never touch the network. Contract request: a
 * resolver interface in contracts (Providers) so this lives behind packages/providers.
 */

export type HostResolver = (host: string, settings: RequestSettings) => Promise<string[]>;

export class ResolveError extends Error {}

/** Settings key holding the DNS-over-HTTPS JSON endpoint (an https URL). */
export const DOH_URL_KEY = 'admin.resolver.doh_url';
const RECORD_TYPES = [
  { name: 'A', code: 1 },
  { name: 'AAAA', code: 28 },
];

export function dohResolver(timeoutMs = 3000): HostResolver {
  return async (host, settings) => {
    const endpoint = settings.raw(DOH_URL_KEY);
    if (typeof endpoint !== 'string' || endpoint === '') throw new ResolveError(`no resolver configured; set ${DOH_URL_KEY}`);
    const out: string[] = [];
    for (const t of RECORD_TYPES) {
      const url = `${endpoint}?name=${encodeURIComponent(host)}&type=${t.name}`;
      let body: { Status?: number; Answer?: { type: number; data: string }[] };
      try {
        const res = await fetch(url, { headers: { accept: 'application/dns-json' }, signal: AbortSignal.timeout(timeoutMs) });
        if (!res.ok) throw new Error(`resolver answered ${res.status}`);
        body = (await res.json()) as typeof body;
      } catch (e) {
        throw new ResolveError(`lookup failed: ${String(e)}`);
      }
      if (body.Status !== 0 && body.Status !== 3) throw new ResolveError(`lookup failed with DNS status ${body.Status}`);
      for (const a of body.Answer ?? []) if (a.type === t.code && IpAddress.safeParse(a.data).success) out.push(a.data);
    }
    return out;
  };
}

export const isIpLiteral = (host: string) => IpAddress.safeParse(host).success;

/* ---------- CIDR membership ---------- */

function v4(addr: string): bigint | null {
  const parts = addr.split('.');
  if (parts.length !== 4) return null;
  let n = 0n;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p) || Number(p) > 255) return null;
    n = (n << 8n) | BigInt(Number(p));
  }
  return n;
}

function v6(addr: string): bigint | null {
  let a = addr.toLowerCase().split('%')[0]!;
  const tail = /(\d+\.\d+\.\d+\.\d+)$/.exec(a);
  if (tail) {
    const n = v4(tail[1]!);
    if (n === null) return null;
    a = a.slice(0, -tail[1]!.length) + ((n >> 16n) & 0xffffn).toString(16) + ':' + (n & 0xffffn).toString(16);
  }
  const halves = a.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - rest.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill('0'), ...rest];
  let n = 0n;
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    n = (n << 16n) | BigInt(parseInt(g, 16));
  }
  return n;
}

function parse(addr: string): { n: bigint; bits: number } | null {
  if (addr.includes(':')) {
    const n = v6(addr);
    return n === null ? null : { n, bits: 128 };
  }
  const n = v4(addr);
  return n === null ? null : { n, bits: 32 };
}

/** True when the address lies inside the CIDR prefix (same family only). */
export function cidrContains(cidr: string, addr: string): boolean {
  const [net, lenRaw] = cidr.split('/');
  const base = parse(net ?? '');
  const ip = parse(addr);
  if (!base || !ip || base.bits !== ip.bits) return false;
  const len = Number(lenRaw ?? base.bits);
  if (!Number.isInteger(len) || len < 0 || len > base.bits) return false;
  const shift = BigInt(base.bits - len);
  return base.n >> shift === ip.n >> shift;
}

export const inRanges = (ranges: readonly PublishedRange[], addr: string) => ranges.some((r) => cidrContains(r.prefix, addr));
