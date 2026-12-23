import type { Asn, BgpStateInput, OriginShare, RoutesContext } from '@routemon/contracts';

/**
 * Pure mapping from Cloudflare Radar BGP responses to contract shapes.
 *
 * Routes (GET /radar/bgp/routes/realtime?prefix=...):
 *   - origin is the last AS_PATH entry of each route (see originOf for a trailing AS_SET);
 *   - a peer is a distinct (collector, peer_asn) pair; peerShare is the share of peers whose
 *     route has that origin (0..1), out of the peers whose origin is known (an empty path or a
 *     multi-member trailing AS_SET has none);
 *   - distinctPathCount counts distinct AS_PATHs; collectorCount counts distinct collectors;
 *   - campaignAsnPresent is true when a campaign ASN appears at any position of any AS_PATH.
 */

export interface RadarRoute {
  as_path?: unknown;
  collector?: unknown;
  peer_asn?: unknown;
  prefix?: unknown;
  timestamp?: unknown;
}

export interface RadarRoutesResult {
  meta?: { data_time?: unknown; query_time?: unknown; collectors?: unknown };
  routes?: unknown;
}

export interface RadarPrefixOrigin {
  origin?: unknown;
  prefix?: unknown;
  peer_count?: unknown;
}

export interface RadarPfx2AsResult {
  prefix_origins?: unknown;
}

/** Envelope of every Cloudflare API response. */
export interface RadarEnvelope<T> {
  success?: boolean;
  errors?: { code?: number; message?: string }[];
  result?: T;
}

const ISO_Z = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

/** A UTC ISO timestamp: kept verbatim when already canonical, otherwise normalised; null if unparseable. */
export function isoOrNull(value: unknown): string | null {
  if (typeof value !== 'string' || value === '') return null;
  if (ISO_Z.test(value)) return value;
  const t = Date.parse(value);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

const asAsn = (v: unknown): Asn | null => {
  const n = typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : v;
  return typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= 4294967295 ? n : null;
};

/** AS_PATH as a flat list of ASNs. AS_SETs (nested arrays) are flattened in place. */
export function flatPath(path: unknown): Asn[] {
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

/**
 * Origin of one AS_PATH: its last entry. A trailing AS_SET with one member is that member; a
 * trailing AS_SET with several members has no single origin (any member may have originated the
 * route), so the route is left out of the origin shares rather than credited to an arbitrary one.
 */
export function originOf(path: unknown): Asn | null {
  if (!Array.isArray(path) || path.length === 0) return null;
  const last: unknown = path[path.length - 1];
  if (!Array.isArray(last)) return asAsn(last);
  const members = [...new Set(flatPath(last))];
  return members.length === 1 ? members[0]! : null;
}

const round6 = (x: number) => Math.round(x * 1e6) / 1e6;

export function mapRoutes(
  result: RadarRoutesResult | undefined,
  prefix: string,
  context: RoutesContext,
  now: () => Date,
): BgpStateInput {
  const routes = Array.isArray(result?.routes) ? (result!.routes as RadarRoute[]) : [];
  const campaign = new Set(context.campaignAsns);

  const peers = new Set<string>();
  /** Peers with at least one route whose origin is known: the denominator of origin shares. */
  const attributed = new Set<string>();
  const peersByOrigin = new Map<Asn, Set<string>>();
  const paths = new Set<string>();
  const collectors = new Set<string>();
  const seen = new Set<Asn>();

  for (const r of routes) {
    // Radar filters by prefix server-side; ignore anything else defensively.
    if (typeof r.prefix === 'string' && r.prefix !== prefix) continue;
    const path = flatPath(r.as_path);
    const collector = typeof r.collector === 'string' ? r.collector : '';
    const peer = `${collector}|${asAsn(r.peer_asn) ?? 'x'}`;
    peers.add(peer);
    if (collector) collectors.add(collector);
    if (path.length === 0) continue;
    paths.add(path.join(' '));
    for (const a of path) if (campaign.has(a)) seen.add(a);
    const origin = originOf(r.as_path);
    if (origin === null) continue;
    attributed.add(peer);
    let set = peersByOrigin.get(origin);
    if (!set) peersByOrigin.set(origin, (set = new Set()));
    set.add(peer);
  }

  const total = peers.size;
  const shareBase = attributed.size;
  const origins: OriginShare[] = [...peersByOrigin.entries()]
    .map(([asn, set]) => ({ asn, peerShare: shareBase === 0 ? 0 : round6(set.size / shareBase) }))
    .sort((a, b) => b.peerShare - a.peerShare || a.asn - b.asn);

  return {
    prefix,
    regionId: context.regionId,
    polledAt: isoOrNull(result?.meta?.data_time) ?? isoOrNull(result?.meta?.query_time) ?? now().toISOString(),
    origins,
    distinctPathCount: paths.size,
    peerCount: total,
    collectorCount: collectors.size,
    campaignAsnPresent: seen.size > 0,
    campaignAsnsSeen: [...seen].sort((a, b) => a - b),
    rawKey: null,
  };
}

/* ---------- CIDR helpers (kept local: providers import only contracts) ---------- */

function parseCidr(cidr: string): { v: 4 | 6; bits: bigint; len: number } | null {
  const [addr, lenText] = cidr.split('/');
  if (!addr || lenText === undefined || !/^\d+$/.test(lenText)) return null;
  const len = Number(lenText);
  if (addr.includes(':')) {
    const bits = v6(addr);
    return bits === null || len > 128 ? null : { v: 6, bits, len };
  }
  const parts = addr.split('.');
  if (parts.length !== 4 || len > 32) return null;
  let bits = 0n;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p) || Number(p) > 255) return null;
    bits = (bits << 8n) | BigInt(p);
  }
  return { v: 4, bits, len };
}

function v6(addr: string): bigint | null {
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

/** True when `inner` is equal to or more specific than `outer`. */
export function cidrWithin(inner: string, outer: string): boolean {
  const a = parseCidr(inner);
  const b = parseCidr(outer);
  if (!a || !b || a.v !== b.v || a.len < b.len) return false;
  const width = a.v === 4 ? 32n : 128n;
  const shift = width - BigInt(b.len);
  return a.bits >> shift === b.bits >> shift;
}

/** Announced prefixes equal to or more specific than `range`, de-duplicated and sorted. */
/** Prefixes whose origin is the ASN, sorted. Rows with another origin are dropped defensively. */
export function mapOriginatedBy(result: RadarPfx2AsResult | undefined, asn: Asn): string[] {
  const rows = Array.isArray(result?.prefix_origins) ? (result!.prefix_origins as RadarPrefixOrigin[]) : [];
  const out = new Set<string>();
  for (const r of rows) if (typeof r.prefix === 'string' && r.prefix.includes('/') && asAsn(r.origin) === asn) out.add(r.prefix);
  return [...out].sort();
}

export function mapPrefixesWithin(result: RadarPfx2AsResult | undefined, range: string): string[] {
  const rows = Array.isArray(result?.prefix_origins) ? (result!.prefix_origins as RadarPrefixOrigin[]) : [];
  const out = new Set<string>();
  for (const r of rows) if (typeof r.prefix === 'string' && cidrWithin(r.prefix, range)) out.add(r.prefix);
  return [...out].sort();
}
