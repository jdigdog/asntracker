import type { Asn } from '../common';

/** A lookup could not answer (rate limit, timeout, server error, budget spent). Not "no route". */
export class LookupFailedError extends Error {
  constructor(
    message: string,
    /** When the lookup may be tried again, if known (ISO 8601). */
    readonly retryAt: string | null = null,
  ) {
    super(message);
    this.name = 'LookupFailedError';
  }
}

/**
 * Cap on lookups that go to the network. Cached answers cost nothing. It may be a time-window
 * budget whose `remaining` is computed when read.
 */
export interface LookupBudget {
  /** Network lookups still allowed. The lookup decrements it and fails once it is 0. */
  remaining: number;
}

export interface OriginLookupOptions {
  /** Accept a cached answer only if it is at most this old. */
  maxAgeMs?: number;
  budget?: LookupBudget;
}

/** Prefix-to-origin lookup used for hop enrichment. */
export interface OriginLookup {
  /**
   * Origin ASN for an address as seen at a given time. Null means no covering route is known.
   * Throws LookupFailedError when the lookup could not answer, so callers can tell a failure
   * from "no route". Answers may come from a cache and reflect the table at lookup time.
   */
  originAt(address: string, at: string, options?: OriginLookupOptions): Promise<Asn | null>;
}

export interface AsnNameLookup {
  /** Holder name, or null when none is known. Throws LookupFailedError when it could not answer. */
  name(asn: Asn, options?: { budget?: LookupBudget }): Promise<string | null>;
}
