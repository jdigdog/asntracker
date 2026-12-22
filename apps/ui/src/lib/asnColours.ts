import type { AsnRole } from '@routemon/contracts';
import type { Theme } from '../theme/tokens';

/**
 * Path palette slots transit networks use. The others are kept for roles: slot 2 (green) is
 * too close to the region ASN's `ok`, slots 6 and 7 are the excluded-network and probe-network
 * colours (a test checks they stay apart in both themes).
 */
export const TRANSIT_SLOTS = [0, 1, 3, 4, 5] as const;

/**
 * One colour per network: by campaign role where it is known (the region ASN is always `ok`),
 * otherwise a transit colour from the ASN. Unknown ASN (null) is muted. A chart showing several
 * networks should use `asnColourer`, which keeps distinct transit ASNs apart; this function on
 * its own can give two transit ASNs the same colour (it is the colourer's fallback once its
 * slots run out).
 */
export function asnColour(t: Theme, asn: number | null, role: AsnRole | null | undefined): string {
  if (asn === null) return t.textMuted;
  if (role === 'region') return t.ok;
  if (role === 'excluded_source' || role === 'probe_network') return t.asnRoles[role];
  return t.paths[TRANSIT_SLOTS[asn % TRANSIT_SLOTS.length]!]!;
}

/**
 * A colour function for one view. Role colours as `asnColour`; transit networks (role null or
 * other) take the transit slots in order of first appearance, so distinct transit ASNs in the
 * view never share a colour while slots remain, then fall back to `asnColour`'s per-ASN slot.
 * Call it in a stable order (e.g. the view's sorted ASN list) so colours do not move between
 * renders. `roleOf` should answer from data known on first render (the region ASN, the
 * campaign's excluded networks) so colours do not change when directory names arrive.
 */
export function asnColourer(t: Theme, roleOf: (asn: number) => AsnRole | null | undefined): (asn: number | null) => string {
  const transit = new Map<number, string>();
  return (asn) => {
    if (asn === null) return t.textMuted;
    const role = roleOf(asn);
    if (role && role !== 'other') return asnColour(t, asn, role);
    let c = transit.get(asn);
    if (c === undefined) {
      const slot = TRANSIT_SLOTS[transit.size];
      c = slot !== undefined ? t.paths[slot]! : asnColour(t, asn, null);
      transit.set(asn, c);
    }
    return c;
  };
}
