import { readFileSync } from 'node:fs';
import { planSeed, type ProbeInfo, type Source } from '@routemon/contracts';
import { PROBE_FIXTURES, loadFixture } from '@routemon/contracts/fixtures';
import { describe, expect, it } from 'vitest';
import { cityKey, eligibleProbes, isEligible, matchResults, selectSources } from './selection';

const SEED = JSON.parse(readFileSync(new URL('../../../../../seed/campaign-1.json', import.meta.url), 'utf8')) as unknown;
const plan = planSeed(SEED, '2026-12-18T00:00:00Z');
const AMAZON = plan.campaign.excludedSourceAsns;
const rules = { excludedAsns: AMAZON };

const probe = (city: string, asn: number, tags: string[] = ['eyeball-network'], country = 'ZZ'): ProbeInfo => ({
  id: null,
  city,
  country,
  asn,
  network: `net-${asn}`,
  tags,
});

/**
 * A probe list shaped like the real one: in every seeded metro there are probes on each excluded
 * network and a datacenter probe tagged with a cloud region, and (except where noted) one or two
 * eligible probes.
 */
function worldProbes(missingMetros: string[] = []): ProbeInfo[] {
  const out: ProbeInfo[] = [];
  const metros = [...new Set(plan.sources.map((s) => s.metro))];
  metros.forEach((metro, i) => {
    for (const asn of AMAZON) out.push(probe(metro, asn, ['datacenter-network', `aws-zz-${i}`]));
    out.push(probe(metro, 64600 + i, ['datacenter-network', `aws-zz-${i}`]));
    if (missingMetros.includes(metro)) return;
    out.push(probe(metro, 64700 + i, ['datacenter-network']));
    out.push(probe(metro, 64800 + i, ['eyeball-network']));
  });
  return out;
}

describe('eligibility', () => {
  it('drops the fixture probes on excluded networks and with cloud tags', () => {
    const f = loadFixture(`${PROBE_FIXTURES}/probes-list.json`);
    const response = f.response as { location: { city: string; country: string; asn: number; network: string }; tags: string[] }[];
    const probes: ProbeInfo[] = response.map((p) => ({ id: null, city: p.location.city, country: p.location.country, asn: p.location.asn, network: p.location.network, tags: p.tags }));
    const excluded = f.context.excludedSourceAsns as number[];
    expect(eligibleProbes(probes, { excludedAsns: excluded })).toEqual((f.expected as { eligible: ProbeInfo[] }).eligible);
  });

  it('matches tag prefixes case-insensitively and keeps probes with no ASN', () => {
    expect(isEligible({ asn: 64500, tags: ['AWS-zz-1'] }, rules)).toBe(false);
    expect(isEligible({ asn: null, tags: [] }, rules)).toBe(true);
  });
});

describe('source selection on the seeded slots', () => {
  const primaries = plan.sources.filter((s) => s.fallbackFor === null);

  it('fills every primary slot and never selects an excluded network or cloud-tagged probe', () => {
    const probes = worldProbes();
    const { chosen, empty } = selectSources(plan.sources, probes, rules);
    expect(empty).toEqual([]);
    expect(chosen).toHaveLength(primaries.length);
    expect(chosen.map((c) => c.slot.id).sort()).toEqual(primaries.map((s) => s.id).sort());
    for (const c of chosen) {
      expect(c.selector.asn).not.toBeNull();
      expect(AMAZON).not.toContain(c.selector.asn);
      const used = probes.filter((p) => p.asn === c.selector.asn && cityKey(p.city) === cityKey(c.selector.city));
      expect(used.length).toBeGreaterThan(0);
      for (const p of used) expect(p.tags.some((t) => t.startsWith('aws-'))).toBe(false);
      expect(c.fallback).toBe(false);
    }
  });

  it('prefers the eyeball network when pinning an ASN', () => {
    const { chosen } = selectSources(plan.sources, worldProbes(), rules);
    for (const c of chosen) expect(String(c.selector.asn).startsWith('648')).toBe(true);
  });

  it('uses the configured fallback metro when a slot has no eligible probe, and records it as the source', () => {
    const withFallback = primaries.find((p) => plan.sources.some((s) => s.fallbackFor === p.id))!;
    const fallback = plan.sources.filter((s) => s.fallbackFor === withFallback.id).sort((a, b) => a.rank - b.rank)[0]!;
    // The primary metro only has excluded probes left.
    const { chosen, empty } = selectSources(plan.sources, worldProbes([withFallback.metro]), rules);
    expect(empty).toEqual([]);
    const c = chosen.find((x) => x.slot.id === withFallback.id)!;
    expect(c.fallback).toBe(true);
    expect(c.source.id).toBe(fallback.id);
    expect(c.selector.sourceId).toBe(fallback.id);
    expect(cityKey(c.selector.city)).toBe(cityKey(fallback.metro));
  });

  it('reports a slot as empty when neither it nor its fallbacks have an eligible probe', () => {
    const lonely = primaries.find((p) => !plan.sources.some((s) => s.fallbackFor === p.id))!;
    const { chosen, empty } = selectSources(plan.sources, worldProbes([lonely.metro]), rules);
    expect(empty.map((s) => s.id)).toEqual([lonely.id]);
    expect(chosen).toHaveLength(primaries.length - 1);
  });

  it('keeps the ASN that ran last time while it is still available', () => {
    const slot = primaries[0]!;
    const idx = [...new Set(plan.sources.map((s) => s.metro))].indexOf(slot.metro);
    const sticky: Source = { ...slot, lastProbe: { asn: 64700 + idx, city: slot.metro, country: 'ZZ', network: null, at: '2026-12-18T00:00:00Z' } };
    const sources = plan.sources.map((s) => (s.id === slot.id ? sticky : s));
    const c = selectSources(sources, worldProbes(), rules).chosen.find((x) => x.slot.id === slot.id)!;
    expect(c.selector.asn).toBe(64700 + idx);
  });

  it('honours a slot ASN, a slot country, disabled slots and the only filter', () => {
    const slot = primaries[0]!;
    const pinned: Source = { ...slot, asn: 64999 };
    const probes = [...worldProbes(), probe(slot.metro, 64999, ['datacenter-network'])];
    const sources = plan.sources.map((s) => (s.id === slot.id ? pinned : s));
    expect(selectSources(sources, probes, rules).chosen.find((c) => c.slot.id === slot.id)!.selector.asn).toBe(64999);

    const wrongCountry = plan.sources.map((s) => (s.id === slot.id ? { ...s, country: 'YY' } : s));
    const r = selectSources(wrongCountry, worldProbes(), rules);
    expect(r.chosen.find((c) => c.slot.id === slot.id)?.fallback ?? true).toBe(true);

    const disabled = plan.sources.map((s) => (s.id === slot.id ? { ...s, enabled: false } : s));
    expect(selectSources(disabled, worldProbes(), rules).chosen.some((c) => c.slot.id === slot.id)).toBe(false);

    expect(selectSources(plan.sources, worldProbes(), rules, [slot.id]).chosen.map((c) => c.slot.id)).toEqual([slot.id]);
  });

  it('never sends a selector without an ASN', () => {
    const slot = primaries.find((p) => !plan.sources.some((s) => s.fallbackFor === p.id))!;
    // The metro's only eligible probe has no ASN: a city-only location could land anywhere.
    const probes = [...worldProbes([slot.metro]), { id: null, city: slot.metro, country: 'ZZ', asn: null, network: null, tags: [] }];
    const { chosen, empty } = selectSources(plan.sources, probes, rules);
    expect(empty.map((s) => s.id)).toEqual([slot.id]);
    for (const c of chosen) expect(typeof c.selector.asn).toBe('number');
  });

  it('never sends a city+ASN location that could also land on an excluded probe', () => {
    const slot = primaries.find((p) => !plan.sources.some((s) => s.fallbackFor === p.id))!;
    // Same city, same ASN: one eyeball probe and one cloud-tagged probe. The location is unsafe.
    const shared = 64990;
    const probes = [
      ...worldProbes([slot.metro]),
      probe(slot.metro, shared, ['eyeball-network']),
      probe(slot.metro, shared, ['datacenter-network', 'aws-zz-9']),
    ];
    expect(selectSources(plan.sources, probes, rules).empty.map((s) => s.id)).toEqual([slot.id]);
    // With a second, clean network in the metro, that one is used instead.
    const withClean = [...probes, probe(slot.metro, 64991, ['datacenter-network'])];
    const c = selectSources(plan.sources, withClean, rules).chosen.find((x) => x.slot.id === slot.id)!;
    expect(c.selector.asn).toBe(64991);
  });

  it('a location is checked against probes in the same country only when the selector names one', () => {
    const slot = primaries.find((p) => !plan.sources.some((s) => s.fallbackFor === p.id))!;
    const probes = [
      ...worldProbes([slot.metro]),
      probe(slot.metro, 64992, ['eyeball-network'], 'ZZ'),
      // Same city name and ASN in another country, cloud-tagged: the selector pins country ZZ.
      probe(slot.metro, 64992, ['aws-yy-1'], 'YY'),
    ];
    const c = selectSources(plan.sources, probes, rules).chosen.find((x) => x.slot.id === slot.id)!;
    expect(c.selector).toMatchObject({ asn: 64992, country: 'ZZ' });
  });

  it('matches cities regardless of accents and case', () => {
    expect(cityKey('São  Paulo')).toBe(cityKey('sao paulo'));
  });
});

describe('result matching', () => {
  const selectors = [
    { sourceId: 'a', city: 'Alpha', asn: 64501 },
    { sourceId: 'b', city: 'Alpha', asn: 64502 },
    { sourceId: 'c', city: 'Gamma' },
  ];
  const id = (city: string, asn: number | null) => ({ asn, city, country: null, network: null });

  it('pairs by city and ASN regardless of order', () => {
    expect(matchResults(selectors, [id('Gamma', 64503), id('Alpha', 64502), id('Alpha', 64501)])).toEqual(['c', 'b', 'a']);
  });

  it('falls back to position and leaves extra results unmatched', () => {
    expect(matchResults(selectors.slice(0, 1), [id('Elsewhere', null), id('Alpha', 64501)])).toEqual(['a', null]);
  });
});
