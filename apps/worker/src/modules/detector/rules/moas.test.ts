import { describe, expect, it } from 'vitest';
import { TEST_SETTINGS, bgpState } from '../testing';
import { moas } from './moas';

const one = bgpState([{ asn: 64496, peerShare: 1 }]);
const two = bgpState([{ asn: 64500, peerShare: 0.6 }, { asn: 64496, peerShare: 0.4 }]);
const three = bgpState([{ asn: 64500, peerShare: 0.5 }, { asn: 64496, peerShare: 0.3 }, { asn: 64497, peerShare: 0.2 }]);
const run = (state: typeof one, previous: typeof one | null) => moas.evaluate({ kind: 'bgp', state, previous, campaignAsns: [64500] }, TEST_SETTINGS);

describe('MOAS', () => {
  it('fires when two origins coexist and the previous state had one', () => {
    const out = run(two, one);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ type: 'MOAS', severity: 'medium', before: { kind: 'bgp_state', id: one.id }, after: { kind: 'bgp_state', id: two.id } });
    expect(out[0]!.detail).toMatchObject({ originsBefore: [64496], originsAfter: [64496, 64500] });
  });

  it('boundary: exactly one origin does not fire; going from one to three does', () => {
    expect(run(one, one)).toEqual([]);
    expect(run(three, one)).toHaveLength(1);
  });

  it('fires on onset only, and not on the first state of a prefix', () => {
    expect(run(two, two)).toEqual([]);
    expect(run(three, two)).toEqual([]);
    expect(run(two, null)).toEqual([]);
  });
});
