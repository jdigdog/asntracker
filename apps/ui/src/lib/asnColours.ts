import type { AsnRole } from '@routemon/contracts';
import type { Theme } from '../theme/tokens';

/**
 * Path palette slots transit networks use. The others are kept for roles: slot 2 (green) is
 * too close to the region ASN's `ok`, slots 6 and 7 are the excluded-network and probe-network
 * colours (a test checks they stay apart in both themes).
 */
export const TRANSIT_SLOTS = [0, 1, 3, 4, 5] as const;

/**
 * One colour per network in every chart: by campaign role where it is known (the region ASN is
 * always `ok`), otherwise a stable transit colour from the ASN. Unknown ASN (null) is muted.
 */
export function asnColour(t: Theme, asn: number | null, role: AsnRole | null | undefined): string {
  if (asn === null) return t.textMuted;
  if (role === 'region') return t.ok;
  if (role === 'excluded_source' || role === 'probe_network') return t.asnRoles[role];
  return t.paths[TRANSIT_SLOTS[asn % TRANSIT_SLOTS.length]!]!;
}
