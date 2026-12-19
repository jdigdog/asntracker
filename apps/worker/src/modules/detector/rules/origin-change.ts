import { EVENT_SEVERITY, type Asn, type BgpState, type Detector, type DetectorInput, type EventDraft } from '@routemon/contracts';
import { isBgpInput } from './types';

const VERSION = 1;

export const originAsns = (s: Pick<BgpState, 'origins'>): Asn[] => [...new Set(s.origins.map((o) => o.asn))].sort((a, b) => a - b);

/** Campaign ASNs seen anywhere in the state's AS_PATHs (or as origin). */
export function campaignAsnsIn(s: Pick<BgpState, 'origins' | 'campaignAsnsSeen'>, campaignAsns: readonly Asn[]): Asn[] {
  const seen = new Set([...s.campaignAsnsSeen, ...s.origins.map((o) => o.asn)]);
  return campaignAsns.filter((a) => seen.has(a)).sort((a, b) => a - b);
}

/**
 * ORIGIN_CHANGE: a BGP state gains an origin ASN its previous state lacked, or a campaign ASN
 * appears (at any AS_PATH position) that the previous state did not show. The first state of
 * a prefix has nothing to compare with and raises nothing.
 */
export const originChange: Detector = {
  type: 'ORIGIN_CHANGE',
  version: VERSION,
  accepts: ['bgp'],
  evaluate(input: DetectorInput): EventDraft[] {
    if (!isBgpInput(input) || input.previous === null) return [];
    const { state, previous, campaignAsns } = input;
    const before = originAsns(previous);
    const after = originAsns(state);
    const gained = after.filter((a) => !before.includes(a));
    const campaignBefore = campaignAsnsIn(previous, campaignAsns);
    const campaignAppeared = campaignAsnsIn(state, campaignAsns).filter((a) => !campaignBefore.includes(a));
    if (gained.length === 0 && campaignAppeared.length === 0) return [];
    return [
      {
        type: 'ORIGIN_CHANGE',
        severity: EVENT_SEVERITY.ORIGIN_CHANGE,
        regionId: state.regionId,
        sourceId: null,
        targetId: null,
        prefix: state.prefix,
        occurredAt: state.polledAt,
        before: { kind: 'bgp_state', id: previous.id },
        after: { kind: 'bgp_state', id: state.id },
        detail: {
          bgpStateId: state.id,
          originsBefore: before,
          originsAfter: after,
          originsGained: gained,
          originsLost: before.filter((a) => !after.includes(a)),
          campaignAsnsAppeared: campaignAppeared,
          originShares: state.origins.map((o) => ({ asn: o.asn, peerShare: o.peerShare })),
          peerCount: state.peerCount,
          collectorCount: state.collectorCount,
        },
        ruleVersion: VERSION,
      },
    ];
  },
};
