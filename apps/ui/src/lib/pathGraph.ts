import type { Hop, Path } from '@routemon/contracts';

/** Which of the two compared paths a node or link belongs to. */
export type Side = 'both' | 'before' | 'after';

export interface GraphNode {
  id: string;
  kind: 'source' | 'hop' | 'silent';
  side: Side;
  /** Column after compaction (0 is the probe); always right of every node linking into it. */
  col: number;
  /** 0: only in the before path, 1: shared (or the only path), 2: only in the after path. */
  row: 0 | 1 | 2;
  /** The hop as seen in the after path (or the only path), and in the before path when shared. */
  hop: Hop | null;
  beforeHop: Hop | null;
  ttlFrom: number;
  ttlTo: number;
  asn: number | null;
  asnName: string | null;
}

export interface GraphLink {
  from: string;
  to: string;
  side: Side;
}

export interface PathGraph {
  nodes: GraphNode[];
  links: GraphLink[];
  cols: number;
  /** True when there are two paths to compare (otherwise nothing is "added" or "removed"). */
  compare: boolean;
  rowsUsed: (0 | 1 | 2)[];
}

interface Stop {
  id: string;
  kind: GraphNode['kind'];
  hop: Hop | null;
  ttlFrom: number;
  ttlTo: number;
}

/** A path as stops: the probe, then each answering address, with silent runs as one stop. */
function stops(path: Path): Stop[] {
  const out: Stop[] = [{ id: 'source', kind: 'source', hop: null, ttlFrom: 0, ttlTo: 0 }];
  for (const h of [...path.hops].sort((a, b) => a.ttl - b.ttl)) {
    const last = out[out.length - 1]!;
    if (!h.answered) {
      if (last.kind === 'silent') {
        last.ttlTo = h.ttl;
        last.id = `silent:${last.ttlFrom}-${h.ttl}`;
      } else out.push({ id: `silent:${h.ttl}-${h.ttl}`, kind: 'silent', hop: null, ttlFrom: h.ttl, ttlTo: h.ttl });
      continue;
    }
    const id = h.address ? `ip:${h.address}` : `ttl:${h.ttl}`;
    // A routing loop repeats an address; keep its first appearance so the graph stays a path.
    if (out.some((s) => s.id === id)) continue;
    out.push({ id, kind: 'hop', hop: h, ttlFrom: h.ttl, ttlTo: h.ttl });
  }
  return out;
}

/**
 * Lays the before and after hop paths out as one graph, the way a path visualization reads:
 * hops both paths share sit on the middle row, hops only the old path used sit above (removed),
 * hops only the new path uses sit below (added). Columns follow hop number (TTL), compacted so
 * a silent run takes one column; a node always sits right of every node that links into it.
 */
export function layoutPathGraph(before: Path | null, after: Path | null): PathGraph {
  const compare = !!before && !!after;
  const nodes = new Map<string, GraphNode>();
  const links = new Map<string, GraphLink>();
  const add = (path: Path, side: 'before' | 'after') => {
    const list = stops(path);
    list.forEach((s, i) => {
      const existing = nodes.get(s.id);
      if (existing) {
        if (existing.side !== side) existing.side = 'both';
        if (side === 'before') existing.beforeHop = s.hop;
        else {
          existing.beforeHop = existing.hop;
          existing.hop = s.hop;
          existing.asn = s.hop?.asn ?? existing.asn;
          existing.asnName = s.hop?.asnName ?? existing.asnName;
          existing.ttlFrom = s.ttlFrom;
          existing.ttlTo = s.ttlTo;
        }
      } else {
        nodes.set(s.id, {
          id: s.id,
          kind: s.kind,
          side,
          col: 0,
          row: 1,
          hop: s.hop,
          beforeHop: null,
          ttlFrom: s.ttlFrom,
          ttlTo: s.ttlTo,
          asn: s.hop?.asn ?? null,
          asnName: s.hop?.asnName ?? null,
        });
      }
      if (i === 0) return;
      const key = `${list[i - 1]!.id}>${s.id}`;
      const link = links.get(key);
      if (link) {
        if (link.side !== side) link.side = 'both';
      } else links.set(key, { from: list[i - 1]!.id, to: s.id, side });
    });
  };
  if (before) add(before, 'before');
  if (after) add(after, 'after');

  const all = [...nodes.values()];
  for (const n of all) {
    if (!compare) n.side = 'both';
    n.row = n.side === 'both' ? 1 : n.side === 'before' ? 0 : 2;
    if (!compare) for (const l of links.values()) l.side = 'both';
  }
  // Start from hop number, then push every node right of whatever links into it, so no link runs
  // backwards when the two paths reach a shared address at different hop numbers. Bounded passes
  // keep a cycle (two paths visiting shared hops in opposite orders) from looping.
  const level = new Map(all.map((n) => [n.id, n.ttlFrom]));
  const linkList = [...links.values()];
  for (let pass = 0; pass < all.length; pass++) {
    let changed = false;
    for (const l of linkList) {
      const need = level.get(l.from)! + 1;
      if (level.get(l.to)! < need) {
        level.set(l.to, need);
        changed = true;
      }
    }
    if (!changed) break;
  }
  const keys = [...new Set(level.values())].sort((a, b) => a - b);
  const colOf = new Map(keys.map((k, i) => [k, i]));
  for (const n of all) n.col = colOf.get(level.get(n.id)!)!;
  const rowsUsed = ([0, 1, 2] as const).filter((r) => all.some((n) => n.row === r));
  return { nodes: all, links: [...links.values()], cols: keys.length, compare, rowsUsed };
}
