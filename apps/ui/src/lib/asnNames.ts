import type { AsnInfo, AsnRole } from '@routemon/contracts';
import { useEffect, useMemo, useState } from 'preact/hooks';
import { useApp } from '../app/context';
import { asLabel } from './paths';

/** Names and roles of networks for labels, from the ASN directory. */
export interface AsnNames {
  /** The directory's name, else `fallback` (e.g. a hop's enriched name), else null. */
  name(asn: number | null | undefined, fallback?: string | null): string | null;
  /** The ASN's role in the campaign, or null while unknown. */
  role(asn: number | null | undefined): AsnRole | null;
  /** "AS<n> name" where a name exists, else "AS<n>" ("Unknown AS" for null). */
  label(asn: number | null | undefined, fallback?: string | null): string;
  /** True once the directory has answered for the ASNs this view asked about. */
  ready: boolean;
}

export const asnText = (asn: number | null | undefined, name: string | null | undefined) => (asn == null ? asLabel(asn) : name ? `${asLabel(asn)} ${name}` : asLabel(asn));

/** Labels from a lookup function (the directory cache, or a fixed map in tests). */
export function asnNamesFrom(get: (asn: number) => AsnInfo | undefined, ready = true): AsnNames {
  const name = (asn: number | null | undefined, fallback?: string | null) => (asn == null ? null : (get(asn)?.name ?? fallback ?? null));
  return {
    name,
    role: (asn) => (asn == null ? null : (get(asn)?.role ?? null)),
    label: (asn, fallback) => asnText(asn, name(asn, fallback)),
    ready,
  };
}

/** No directory: bare ASNs, or the fallback names the caller has. */
export const NO_ASN_NAMES: AsnNames = asnNamesFrom(() => undefined, false);

/**
 * Names for the ASNs a view shows. Call it once per view with every ASN the view references,
 * so a view load costs one /api/asns call (none when the session cache already has them); pass
 * enabled=false until the list is complete to avoid a second call for late arrivals.
 */
export function useAsnNames(asns: Iterable<number | null | undefined>, enabled = true): AsnNames {
  const { campaign, asnDirectory } = useApp();
  const list = [...new Set([...asns].filter((a): a is number => typeof a === 'number'))].sort((a, b) => a - b);
  const key = list.join(',');
  const [answered, setAnswered] = useState<string | null>(null);
  const want = `${campaign.id}|${key}`;
  useEffect(() => {
    if (!enabled || !key) return;
    let live = true;
    void asnDirectory.resolve(campaign.id, key.split(',').map(Number)).then(() => {
      if (live) setAnswered(want);
    });
    return () => {
      live = false;
    };
  }, [campaign.id, key, enabled]);
  const ready = !key || answered === want;
  return useMemo(() => asnNamesFrom((asn) => asnDirectory.get(campaign.id, asn), ready), [asnDirectory, campaign.id, ready, answered]);
}
