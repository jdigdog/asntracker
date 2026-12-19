import { describe, expect, it } from 'vitest';
import { isAddress, parsePrefix, prefixLength, within } from './cidr';
import { chooseRegion, regionByAsn, regionByTargets, regionLookup } from './regions';

describe('cidr', () => {
  it('containment for prefixes and addresses, v4 and v6', () => {
    expect(within('192.0.2.128/25', '192.0.2.0/24')).toBe(true);
    expect(within('192.0.2.7', '192.0.2.0/24')).toBe(true);
    expect(within('198.51.100.7', '192.0.2.0/24')).toBe(false);
    expect(within('192.0.2.0/23', '192.0.2.0/24')).toBe(false);
    expect(within('2001:db8::1', '2001:db8::/32')).toBe(true);
    expect(within('::ffff:192.0.2.1', '::ffff:192.0.2.0/120')).toBe(true);
    expect(within('192.0.2.1', '2001:db8::/32')).toBe(false);
    expect(within('0.0.0.0/0', '0.0.0.0/0')).toBe(true);
  });

  it('rejects junk', () => {
    expect(parsePrefix('192.0.2.0/33')).toBeNull();
    expect(parsePrefix('192.0.2/24')).toBeNull();
    expect(parsePrefix('host.example.net')).toBeNull();
    expect(parsePrefix('2001:db8::1::2')).toBeNull();
    expect(isAddress('192.0.2.1')).toBe(true);
    expect(isAddress('192.0.2.0/24')).toBe(false);
    expect(isAddress('netdiag.example.net')).toBe(false);
    expect(prefixLength('2001:db8::/48')).toBe(48);
  });
});

describe('region mapping', () => {
  const regions = [
    { id: 'r1', asn: 64501 },
    { id: 'r2', asn: 64502 },
  ];
  const addrs = new Map([
    ['r1', ['192.0.2.10']],
    ['r2', ['192.0.2.200']],
  ]);

  it('ASN evidence: exactly one region', () => {
    expect(regionByAsn([64496, 64501], regions)).toEqual({ regionId: 'r1', evidence: 'asn' });
    expect(regionByAsn([64501, 64502], regions)).toEqual({ regionId: null, evidence: 'ambiguous' });
    expect(regionByAsn([64496], regions)).toEqual({ regionId: null, evidence: 'none' });
  });

  it('target evidence: exactly one region inside the prefix', () => {
    expect(regionByTargets('192.0.2.0/25', addrs)).toEqual({ regionId: 'r1', evidence: 'target' });
    expect(regionByTargets('192.0.2.0/24', addrs)).toEqual({ regionId: null, evidence: 'ambiguous' });
    expect(regionByTargets('198.51.100.0/24', addrs)).toEqual({ regionId: null, evidence: 'none' });
  });

  it('ASN evidence wins over target evidence; otherwise unassigned', () => {
    expect(chooseRegion('192.0.2.0/25', [64502], regions, addrs)).toEqual({ regionId: 'r2', evidence: 'asn' });
    expect(chooseRegion('192.0.2.0/24', [], regions, addrs)).toEqual({ regionId: null, evidence: 'ambiguous' });
  });

  it('stream lookup: exact watched prefix, else the most specific assigned container', () => {
    const lookup = regionLookup([
      { prefix: '192.0.2.0/24', regionId: 'r1' },
      { prefix: '192.0.2.128/25', regionId: 'r2' },
      { prefix: '192.0.2.0/26', regionId: null },
    ]);
    expect(lookup('192.0.2.0/26')).toBeNull();
    expect(lookup('192.0.2.192/26')).toBe('r2');
    expect(lookup('192.0.2.64/27')).toBe('r1');
    expect(lookup('198.51.100.0/24')).toBeNull();
  });
});
