import type { BgpState, BgpStateInput } from '@routemon/contracts';
import { BGP_POLL_FIXTURES, listFixtures, loadFixture } from '@routemon/contracts/fixtures';
import { describe, expect, it } from 'vitest';
import { TEST_SETTINGS, bgpState } from '../testing';
import { originChange } from './origin-change';

const OLD = 64496;
const NEW = 64500;
const run = (state: BgpState, previous: BgpState | null, campaignAsns = [NEW]) =>
  originChange.evaluate({ kind: 'bgp', state, previous, campaignAsns }, TEST_SETTINGS);

/** Provider fixtures: the adapter's expected state for each case. */
function fixtureState(suffix: string, id: number): BgpState {
  const file = listFixtures(BGP_POLL_FIXTURES).find((f) => f.endsWith(suffix))!;
  const fx = loadFixture(file);
  return { id, ...(fx.expected as { state: BgpStateInput }).state };
}

describe('ORIGIN_CHANGE', () => {
  it('fires when a state gains an origin the previous state lacked', () => {
    const out = run(bgpState([{ asn: NEW, peerShare: 1 }], { campaignAsnPresent: true, campaignAsnsSeen: [NEW] }), bgpState([{ asn: OLD, peerShare: 1 }]));
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ type: 'ORIGIN_CHANGE', severity: 'high', prefix: '192.0.2.0/24', sourceId: null, targetId: null });
    expect(out[0]!.detail).toMatchObject({ originsBefore: [OLD], originsAfter: [NEW], originsGained: [NEW], originsLost: [OLD], campaignAsnsAppeared: [NEW] });
  });

  it('fires when a campaign ASN first appears anywhere in the AS path, with the origin unchanged', () => {
    const out = run(bgpState([{ asn: OLD, peerShare: 1 }], { campaignAsnPresent: true, campaignAsnsSeen: [NEW] }), bgpState([{ asn: OLD, peerShare: 1 }]));
    expect(out).toHaveLength(1);
    expect(out[0]!.detail).toMatchObject({ originsGained: [], campaignAsnsAppeared: [NEW] });
  });

  it('does not fire when nothing is gained, only lost, or on the first state of a prefix', () => {
    const both = bgpState([{ asn: NEW, peerShare: 0.6 }, { asn: OLD, peerShare: 0.4 }], { campaignAsnsSeen: [NEW] });
    const after = bgpState([{ asn: NEW, peerShare: 1 }], { campaignAsnsSeen: [NEW] });
    expect(run(after, both)).toEqual([]);
    expect(run(after, after)).toEqual([]);
    expect(run(after, null)).toEqual([]);
  });

  it('boundary: a share change of an existing origin is not a change', () => {
    expect(run(bgpState([{ asn: OLD, peerShare: 0.5 }]), bgpState([{ asn: OLD, peerShare: 1 }]))).toEqual([]);
  });

  it('works on the poll adapter fixtures: old origin, then the region ASN', () => {
    const before = fixtureState('-amazon-origin.json', 1);
    const after = fixtureState('-campaign-origin.json', 2);
    const campaignAsns = after.campaignAsnsSeen;
    expect(originChange.evaluate({ kind: 'bgp', state: after, previous: before, campaignAsns }, TEST_SETTINGS)).toHaveLength(1);
    expect(originChange.evaluate({ kind: 'bgp', state: before, previous: before, campaignAsns }, TEST_SETTINGS)).toEqual([]);
  });

  it('ignores sample input', () => {
    expect(originChange.accepts).toEqual(['bgp']);
  });
});
