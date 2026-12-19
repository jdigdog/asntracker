import { EVENT_SEVERITY, type Detector, type DetectorInput, type EventDraft } from '@routemon/contracts';
import { originAsns } from './origin-change';
import { isBgpInput } from './types';

const VERSION = 1;

/** MOAS: two or more origins for a prefix, when the previous state had one. */
export const moas: Detector = {
  type: 'MOAS',
  version: VERSION,
  accepts: ['bgp'],
  evaluate(input: DetectorInput): EventDraft[] {
    if (!isBgpInput(input) || input.previous === null) return [];
    const { state, previous } = input;
    const after = originAsns(state);
    const before = originAsns(previous);
    if (after.length < 2 || before.length !== 1) return [];
    return [
      {
        type: 'MOAS',
        severity: EVENT_SEVERITY.MOAS,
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
          originShares: state.origins.map((o) => ({ asn: o.asn, peerShare: o.peerShare })),
          peerCount: state.peerCount,
        },
        ruleVersion: VERSION,
      },
    ];
  },
};
