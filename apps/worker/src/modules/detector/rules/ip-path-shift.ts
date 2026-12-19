import type { Detector, DetectorInput, EventDraft, Hop, Settings } from '@routemon/contracts';
import { inBaseline } from '../baseline';
import { evaluable, isSampleInput, sampleDraft, sampleFacts } from './types';

const VERSION = 1;

/**
 * Router-level differences between two paths: TTLs where both hops answered with different
 * addresses. Silent hops are an unresolved segment, so a hop that answers on one run and not
 * on the next is not a difference.
 */
export function ipDifferences(before: readonly Hop[], after: readonly Hop[]): { ttl: number; before: string; after: string }[] {
  const prev = new Map(before.filter((h) => h.answered && h.address).map((h) => [h.ttl, h.address!]));
  const out: { ttl: number; before: string; after: string }[] = [];
  for (const h of [...after].sort((a, b) => a.ttl - b.ttl)) {
    if (!h.answered || !h.address) continue;
    const p = prev.get(h.ttl);
    if (p !== undefined && p !== h.address) out.push({ ttl: h.ttl, before: p, after: h.address });
  }
  return out;
}

/**
 * IP_PATH_SHIFT (low severity): the AS path is unchanged and normal, but answered hops moved to
 * different routers, as seen during reconvergence.
 * - Only for window and settle samples: in baseline mode, per-flow load balancing inside one
 *   network would raise this on every round.
 * - Onset only: once per pair, epoch and ip_hash.
 */
export const ipPathShift: Detector = {
  type: 'IP_PATH_SHIFT',
  version: VERSION,
  accepts: ['sample'],
  evaluate(input: DetectorInput, settings: Settings): EventDraft[] {
    if (!isSampleInput(input) || !evaluable(input)) return [];
    const { sample, path, previousPath, baseline } = input;
    if (sample.mode !== 'window' && sample.mode !== 'settle') return [];
    if (sample.reached !== true || path === null || previousPath === null || baseline === null) return [];
    if (path.asHash === null || path.asHash !== previousPath.asHash || !inBaseline(baseline, path.asHash)) return [];
    if (path.ipHash === previousPath.ipHash) return [];
    const diffs = ipDifferences(previousPath.hops, path.hops);
    if (diffs.length === 0) return [];
    if (sampleFacts(input).seenIpHashes.includes(path.ipHash)) return [];
    return [
      sampleDraft(
        'IP_PATH_SHIFT',
        VERSION,
        input,
        settings,
        { before: { kind: 'path', id: previousPath.id }, after: { kind: 'path', id: path.id } },
        { ipHash: path.ipHash, previousIpHash: previousPath.ipHash, asHash: path.asHash, changedHops: diffs },
      ),
    ];
  },
};
