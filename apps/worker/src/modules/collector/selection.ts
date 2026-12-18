import type { Asn, ProbeIdentity, ProbeInfo, ProbeSelector, Source } from '@routemon/contracts';

/**
 * Source selection: which probe fills each source slot.
 *
 * Every enabled primary slot is filled by city (and ASN when the slot names one). When no
 * eligible probe is in the slot's metro, its fallback rows are tried in rank order. Probes on
 * the campaign's excluded networks, or carrying a cloud-hosting tag of an excluded network, are
 * never selected.
 */

/**
 * Probe tags that mark a probe hosted inside the excluded cloud network even when its ASN is
 * not one of the excluded ones (for example a probe in a cloud region announced by a reseller).
 * Contract request: move this to campaign data next to excludedSourceAsns.
 */
export const EXCLUDED_PROBE_TAG_PREFIXES: readonly string[] = ['aws-'];

/** Tag the provider uses for residential and access networks; preferred when pinning an ASN. */
const EYEBALL_TAG = 'eyeball-network';

export interface ExclusionRules {
  excludedAsns: readonly Asn[];
  excludedTagPrefixes?: readonly string[];
}

export interface SlotChoice {
  /** The primary slot being filled. */
  slot: Source;
  /** The row that is used: the slot itself, or one of its fallbacks. */
  source: Source;
  fallback: boolean;
  selector: ProbeSelector;
}

export interface Selection {
  chosen: SlotChoice[];
  /** Primary slots for which neither the slot nor any fallback has an eligible probe. */
  empty: Source[];
}

/** Lower-case, accent-free, punctuation-insensitive city key. */
export function cityKey(city: string | null | undefined): string {
  return (city ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

const sameText = (a: string | null | undefined, b: string | null | undefined) => (a ?? '').toLowerCase() === (b ?? '').toLowerCase();

export function isEligible(probe: Pick<ProbeInfo, 'asn' | 'tags'>, rules: ExclusionRules): boolean {
  if (probe.asn !== null && rules.excludedAsns.includes(probe.asn)) return false;
  const prefixes = rules.excludedTagPrefixes ?? EXCLUDED_PROBE_TAG_PREFIXES;
  return !probe.tags.some((t) => prefixes.some((p) => t.toLowerCase().startsWith(p.toLowerCase())));
}

export function eligibleProbes(probes: readonly ProbeInfo[], rules: ExclusionRules): ProbeInfo[] {
  return probes.filter((p) => isEligible(p, rules));
}

/** Probes a provider location of this city, country (when set) and ASN can land on. */
function locationMatches(probes: readonly ProbeInfo[], city: string, country: string | null, asn: Asn): ProbeInfo[] {
  const key = cityKey(city);
  return probes.filter((p) => cityKey(p.city) === key && p.asn === asn && (country === null || sameText(p.country, country)));
}

/**
 * Selectors a slot can use: one per eligible (ASN, country) in its metro that satisfies the
 * slot's own country and ASN. A selector always names an ASN, and is offered only when every
 * probe in the full list that the same location could land on is eligible: a location that
 * could reach an excluded or cloud-tagged probe is never sent.
 */
function safeSelectors(source: Source, all: readonly ProbeInfo[], rules: ExclusionRules): { probe: ProbeInfo; country: string | null }[] {
  const key = cityKey(source.metro);
  const eligible = all.filter(
    (p) =>
      isEligible(p, rules) &&
      p.asn !== null &&
      cityKey(p.city) === key &&
      (source.country === null || sameText(p.country, source.country)) &&
      (source.asn === null || p.asn === source.asn),
  );
  const out: { probe: ProbeInfo; country: string | null }[] = [];
  const seen = new Set<string>();
  for (const p of eligible) {
    const country = source.country ?? p.country;
    const k = `${p.asn}|${(country ?? '').toLowerCase()}`;
    if (seen.has(k)) continue;
    seen.add(k);
    if (locationMatches(all, p.city ?? source.metro, country, p.asn!).every((x) => isEligible(x, rules))) out.push({ probe: p, country });
  }
  return out;
}

/**
 * The ASN to pin a slot to. A slot with its own ASN keeps it. Otherwise the ASN that ran last
 * time is kept while it is still safe, so consecutive rounds use the same network; failing
 * that, the network with the most eyeball probes in the metro, then the most probes, then the
 * lowest number.
 */
function pinAsn(source: Source, options: readonly { probe: ProbeInfo; country: string | null }[], eligible: readonly ProbeInfo[]) {
  const last = source.lastProbe?.asn ?? null;
  const previous = last === null ? undefined : options.find((o) => o.probe.asn === last);
  if (previous) return previous;
  const key = cityKey(source.metro);
  const score = (asn: number) => {
    const ps = eligible.filter((p) => p.asn === asn && cityKey(p.city) === key);
    return { eyeball: ps.filter((p) => p.tags.includes(EYEBALL_TAG)).length, total: ps.length };
  };
  return [...options].sort((a, b) => {
    const x = score(a.probe.asn!);
    const y = score(b.probe.asn!);
    return y.eyeball - x.eyeball || y.total - x.total || a.probe.asn! - b.probe.asn!;
  })[0]!;
}

/**
 * Fills each enabled primary slot. `only` limits selection to the given slot or source ids.
 * Pure: the same rows and probe list give the same selection.
 */
export function selectSources(
  sources: readonly Source[],
  probes: readonly ProbeInfo[],
  rules: ExclusionRules,
  only?: readonly string[],
): Selection {
  const eligible = eligibleProbes(probes, rules);
  const primaries = sources.filter((s) => s.fallbackFor === null && s.enabled).sort((a, b) => a.id.localeCompare(b.id));
  const chosen: SlotChoice[] = [];
  const empty: Source[] = [];
  for (const slot of primaries) {
    const fallbacks = sources.filter((s) => s.fallbackFor === slot.id && s.enabled).sort((a, b) => a.rank - b.rank || a.id.localeCompare(b.id));
    if (only && !only.includes(slot.id) && !fallbacks.some((f) => only.includes(f.id))) continue;
    let picked: SlotChoice | null = null;
    for (const candidate of [slot, ...fallbacks]) {
      const options = safeSelectors(candidate, probes, rules);
      if (options.length === 0) continue;
      const { probe, country } = pinAsn(candidate, options, eligible);
      picked = {
        slot,
        source: candidate,
        fallback: candidate !== slot,
        selector: { sourceId: candidate.id, city: probe.city ?? candidate.metro, country, asn: probe.asn! },
      };
      break;
    }
    if (picked) chosen.push(picked);
    else empty.push(slot);
  }
  return { chosen, empty };
}

/**
 * Pairs each provider result with the selector it came from: city and ASN first, then city,
 * then position. Returns, per result index, the selector's sourceId or null when none is left.
 */
export function matchResults(selectors: readonly ProbeSelector[], probes: readonly ProbeIdentity[]): (string | null)[] {
  const free = new Set(selectors.map((_, i) => i));
  const take = (pred: (s: ProbeSelector, i: number) => boolean): number | null => {
    for (const i of free) if (pred(selectors[i]!, i)) return i;
    return null;
  };
  return probes.map((p, index) => {
    const city = cityKey(p.city);
    const i =
      take((s) => cityKey(s.city) === city && s.asn !== null && s.asn !== undefined && s.asn === p.asn) ??
      take((s) => cityKey(s.city) === city && (s.asn === null || s.asn === undefined)) ??
      take((s) => cityKey(s.city) === city) ??
      take((_, i) => i === index) ??
      take(() => true);
    if (i === null) return null;
    free.delete(i);
    return selectors[i]!.sourceId;
  });
}
