import type { Hop, Path } from '@routemon/contracts';

/** Consecutive hops in one AS, or a run of hops that did not answer (an unresolved segment). */
export type HopBlock =
  | { kind: 'as'; asn: number | null; asnName: string | null; hops: Hop[] }
  | { kind: 'unresolved'; hops: Hop[] };

/**
 * Groups hops in TTL order. Answered hops group by ASN; silent hops form an unresolved segment,
 * which is drawn distinctly and never read as loss.
 */
export function groupHops(hops: readonly Hop[]): HopBlock[] {
  const out: HopBlock[] = [];
  for (const h of [...hops].sort((a, b) => a.ttl - b.ttl)) {
    const last = out[out.length - 1];
    if (!h.answered) {
      if (last?.kind === 'unresolved') last.hops.push(h);
      else out.push({ kind: 'unresolved', hops: [h] });
      continue;
    }
    if (last?.kind === 'as' && last.asn === h.asn) last.hops.push(h);
    else out.push({ kind: 'as', asn: h.asn, asnName: h.asnName, hops: [h] });
  }
  return out;
}

/** AS path from answered hops, consecutive duplicates collapsed. */
export function asPathOf(hops: readonly Hop[]): number[] {
  const out: number[] = [];
  for (const h of [...hops].sort((a, b) => a.ttl - b.ttl)) if (h.answered && h.asn !== null && out[out.length - 1] !== h.asn) out.push(h.asn);
  return out;
}

export interface PathDiff {
  addedAsns: Set<number>;
  removedAsns: Set<number>;
  /** TTLs whose answering address differs between the two paths. */
  changedTtls: Set<number>;
}

export function diffPaths(before: Path | null, after: Path | null, server?: { addedAsns: number[]; removedAsns: number[] }): PathDiff {
  const a = new Set(asPathOf(before?.hops ?? []));
  const b = new Set(asPathOf(after?.hops ?? []));
  const addedAsns = new Set(server?.addedAsns ?? [...b].filter((x) => !a.has(x)));
  const removedAsns = new Set(server?.removedAsns ?? [...a].filter((x) => !b.has(x)));
  const changedTtls = new Set<number>();
  if (before && after) {
    const addr = new Map(before.hops.map((h) => [h.ttl, h.address]));
    for (const h of after.hops) {
      if (!addr.has(h.ttl)) changedTtls.add(h.ttl);
      else if (addr.get(h.ttl) !== h.address) changedTtls.add(h.ttl);
    }
    for (const h of before.hops) if (!after.hops.some((x) => x.ttl === h.ttl)) changedTtls.add(h.ttl);
  }
  return { addedAsns, removedAsns, changedTtls };
}

/**
 * Stable short labels for distinct paths (P1, P2, ...) in order of first appearance, so a path
 * is named in text as well as coloured.
 */
export function pathLabels(hashes: Iterable<string | null>): Map<string, { label: string; index: number }> {
  const out = new Map<string, { label: string; index: number }>();
  for (const h of hashes) {
    if (h === null || out.has(h)) continue;
    out.set(h, { label: `P${out.size + 1}`, index: out.size });
  }
  return out;
}

export const asLabel = (asn: number | null | undefined) => (asn === null || asn === undefined ? 'Unknown AS' : `AS${asn}`);

/**
 * Names each distinct AS path (by hash) in words, from one hop path per hash: the networks that
 * set it apart from the other paths, e.g. "via <ASN> <network name>". Empty when unknown.
 */
export function describePaths(
  paths: readonly (readonly [string, Path | null])[],
  /** Directory name for an ASN, preferred over the hop's enriched name when given. */
  nameOf: (asn: number) => string | null = () => null,
): (hash: string | null) => string {
  const info = new Map<string, { asns: number[]; names: Map<number, string> }>();
  for (const [hash, path] of paths) {
    if (!path) continue;
    const names = new Map<number, string>();
    for (const h of path.hops) if (h.asn !== null && h.asnName) names.set(h.asn, h.asnName);
    info.set(hash, { asns: asPathOf(path.hops), names });
  }
  const all = [...info.values()];
  const common = new Set(all.length > 1 ? all[0]!.asns.filter((a) => all.every((x) => x.asns.includes(a))) : []);
  return (hash) => {
    const i = hash ? info.get(hash) : undefined;
    if (!i || i.asns.length === 0) return '';
    const distinct = i.asns.filter((a) => !common.has(a));
    const shown = distinct.length ? distinct : i.asns;
    return `via ${shown
      .map((a) => {
        const name = nameOf(a) ?? i.names.get(a);
        return name ? `${asLabel(a)} ${name}` : asLabel(a);
      })
      .join(' \u2192 ')}`;
  };
}

