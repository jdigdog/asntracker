import { describe, expect, it } from 'vitest';
import { asHash, collapsedAsPath, ipHash, ipSequence, isDue, regionMode, regionModes, type Hop } from '../src/index';

const hop = (ttl: number, address: string | null, asn: number | null): Hop => ({
  ttl,
  answered: address !== null,
  address,
  hostname: null,
  asn,
  asnName: null,
  sent: 3,
  received: address ? 3 : 0,
  lossPct: address ? 0 : null,
  rttBestMs: null,
  rttAvgMs: null,
  rttWorstMs: null,
});

describe('path hashing', () => {
  const path = [hop(1, '203.0.113.1', 64501), hop(2, '203.0.113.2', 64501), hop(3, null, null), hop(4, '192.0.2.10', 64500)];

  it('ip sequence marks silent hops and orders by ttl', () => {
    expect(ipSequence([...path].reverse())).toEqual(['203.0.113.1', '203.0.113.2', '*', '192.0.2.10']);
  });

  it('as path collapses repeats and skips silent or unknown hops', () => {
    expect(collapsedAsPath(path)).toEqual([64501, 64500]);
    expect(collapsedAsPath([...path, hop(5, '192.0.2.11', null)])).toEqual([64501, 64500]);
  });

  it('hashes are 32 hex chars, stable, and sensitive to the right inputs', async () => {
    const h = await ipHash(path);
    expect(h).toMatch(/^[0-9a-f]{32}$/);
    expect(await ipHash(path)).toBe(h);
    // A different silent hop count changes ip_hash but not as_hash.
    const longer = [...path.slice(0, 3), hop(4, null, null), { ...path[3]!, ttl: 5 }];
    expect(await ipHash(longer)).not.toBe(h);
    expect(await asHash(longer)).toBe(await asHash(path));
    // Same IPs, different origin ASN: same ip_hash, different as_hash.
    const flipped = path.map((x) => (x.ttl === 4 ? { ...x, asn: 64496 } : x));
    expect(await ipHash(flipped)).toBe(h);
    expect(await asHash(flipped)).not.toBe(await asHash(path));
  });

  it('as_hash is null when no hop has an ASN', async () => {
    expect(await asHash([hop(1, null, null)])).toBeNull();
  });
});

describe('region mode', () => {
  const region = { id: 'r', enabled: true, windowStart: '2027-01-09T17:00:00Z', windowEnd: '2027-01-09T19:00:00Z' };
  const settings = { 'cadence.window.margin_minutes': 60, 'cadence.settle.hours': 24 };
  const at = (s: string) => regionMode(region, new Date(s), settings);

  it('is window from one hour before start to one hour after end, inclusive', () => {
    expect(at('2027-01-09T15:59:59Z')).toBe('baseline');
    expect(at('2027-01-09T16:00:00Z')).toBe('window');
    expect(at('2027-01-09T20:00:00Z')).toBe('window');
  });

  it('settles for the configured hours after the window end, then returns to baseline', () => {
    expect(at('2027-01-09T20:00:01Z')).toBe('settle');
    expect(at('2027-01-10T19:00:00Z')).toBe('settle');
    expect(at('2027-01-10T19:00:01Z')).toBe('baseline');
  });

  it('skips disabled regions', () => {
    const modes = regionModes([region, { ...region, id: 'off', enabled: false }], new Date('2027-01-09T17:00:00Z'), settings);
    expect([...modes.entries()]).toEqual([['r', 'window']]);
  });

  it('isDue aligns periods to the epoch minute', () => {
    expect(isDue(new Date('2027-01-09T17:00:00Z'), 60)).toBe(true);
    expect(isDue(new Date('2027-01-09T17:30:00Z'), 60)).toBe(false);
    expect(isDue(new Date('2027-01-09T17:02:00Z'), 2)).toBe(true);
    expect(isDue(new Date('2027-01-09T17:03:00Z'), 2)).toBe(false);
    expect(isDue(new Date('2027-01-09T17:03:00Z'), 0)).toBe(false);
  });
});
