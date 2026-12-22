import type { AsnInfo } from '@routemon/contracts';

/** The route takes at most this many ASNs per call. */
export const MAX_ASNS_PER_CALL = 100;
/**
 * The API names only a bounded number of ASNs per request (the rest come back with a null
 * name), so an ASN whose name was null is asked again on a later view load, at most this many
 * more times and no sooner than RETRY_NULL_AFTER_MS after the last ask.
 */
export const NULL_NAME_RETRIES = 2;
export const RETRY_NULL_AFTER_MS = 30_000;

/** One /api/asns call: the ASNs (distinct, at most MAX_ASNS_PER_CALL) for a campaign. */
export type AsnBatchLoader = (campaignId: string, asns: number[]) => Promise<AsnInfo[]>;

export interface AsnDirectory {
  /**
   * Directory entries for the ASNs, for one campaign (roles are relative to it). ASNs already
   * known or already being fetched are not asked again; the rest of every request made in the
   * same tick are merged into one call per MAX_ASNS_PER_CALL ASNs. Never rejects: an ASN whose
   * call failed is simply missing from the result (and is asked again next time).
   */
  resolve(campaignId: string, asns: Iterable<number>): Promise<ReadonlyMap<number, AsnInfo>>;
  /** The entry if it is already known, synchronously (for a first render without a flash). */
  get(campaignId: string, asn: number): AsnInfo | undefined;
}

interface Entry {
  info: AsnInfo | undefined;
  /** Settles when the call that asks for this ASN has finished. */
  pending: Promise<void> | null;
  asks: number;
  lastAskAt: number;
}

interface Batch {
  asns: Set<number>;
  done: Promise<void>;
  finish: () => void;
}

/** A valid ASN for the route (1 to 10 digits, 32-bit). */
const validAsn = (n: number) => Number.isInteger(n) && n >= 0 && n <= 4_294_967_295;

/**
 * Session cache of the ASN directory, per campaign. The shell holds one, so every view shares
 * it: a network named once is not asked for again while the page is open.
 */
export function createAsnDirectory(load: AsnBatchLoader, clock: () => number = Date.now): AsnDirectory {
  const campaigns = new Map<string, Map<number, Entry>>();
  const open = new Map<string, Batch>();

  const entriesOf = (campaignId: string) => {
    let m = campaigns.get(campaignId);
    if (!m) campaigns.set(campaignId, (m = new Map()));
    return m;
  };

  const needsAsk = (e: Entry | undefined, now: number) => {
    if (!e) return true;
    if (e.pending) return false;
    if (!e.info) return true; // the last call failed
    return e.info.name === null && e.asks <= NULL_NAME_RETRIES && now - e.lastAskAt >= RETRY_NULL_AFTER_MS;
  };

  async function flush(campaignId: string, batch: Batch) {
    open.delete(campaignId);
    const entries = entriesOf(campaignId);
    const all = [...batch.asns];
    const chunks: number[][] = [];
    for (let i = 0; i < all.length; i += MAX_ASNS_PER_CALL) chunks.push(all.slice(i, i + MAX_ASNS_PER_CALL));
    await Promise.all(
      chunks.map(async (chunk) => {
        try {
          const items = await load(campaignId, chunk);
          for (const info of items) {
            const e = entries.get(info.asn);
            // A null name never replaces a name already known.
            if (e) e.info = info.name === null && e.info?.name ? { ...info, name: e.info.name } : info;
          }
        } catch {
          // Labels fall back to the bare ASN; the next view load asks again.
        }
      }),
    );
    for (const asn of all) {
      const e = entries.get(asn);
      if (e) e.pending = null;
    }
    batch.finish();
  }

  function enqueue(campaignId: string, asn: number, entry: Entry, now: number) {
    let batch = open.get(campaignId);
    if (!batch) {
      let finish!: () => void;
      const done = new Promise<void>((r) => (finish = r));
      batch = { asns: new Set(), done, finish };
      open.set(campaignId, batch);
      const b = batch;
      queueMicrotask(() => void flush(campaignId, b));
    }
    batch.asns.add(asn);
    entry.pending = batch.done;
    entry.asks++;
    entry.lastAskAt = now;
  }

  return {
    async resolve(campaignId, asns) {
      const entries = entriesOf(campaignId);
      const wanted = [...new Set(asns)].filter(validAsn);
      const now = clock();
      const waits = new Set<Promise<void>>();
      for (const asn of wanted) {
        let e = entries.get(asn);
        if (needsAsk(e, now)) {
          if (!e) entries.set(asn, (e = { info: undefined, pending: null, asks: 0, lastAskAt: 0 }));
          enqueue(campaignId, asn, e, now);
        }
        if (e?.pending) waits.add(e.pending);
      }
      await Promise.all(waits);
      const out = new Map<number, AsnInfo>();
      for (const asn of wanted) {
        const info = entries.get(asn)?.info;
        if (info) out.set(asn, info);
      }
      return out;
    },
    get(campaignId, asn) {
      return campaigns.get(campaignId)?.get(asn)?.info;
    },
  };
}
