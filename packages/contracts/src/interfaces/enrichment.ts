import type { Asn } from '../common';

/** Prefix-to-origin lookup used for hop enrichment. */
export interface OriginLookup {
  /** Origin ASN for an address as seen at a given time, or null when unknown. */
  originAt(address: string, at: string): Promise<Asn | null>;
}

export interface AsnNameLookup {
  name(asn: Asn): Promise<string | null>;
}
