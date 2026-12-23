import type { Asn } from '../common';
import type { BgpStateInput, BgpUpdateInput } from '../domain/bgp';

export interface RoutesContext {
  /** Campaign ASNs, matched at any AS_PATH position. */
  campaignAsns: Asn[];
  /** Region the prefix is currently mapped to, copied into the result. */
  regionId: string | null;
}

/** Polling BGP source: current routes for a prefix. */
export interface BgpPollProvider {
  readonly key: string;
  routesForPrefix(prefix: string, context: RoutesContext): Promise<{ state: BgpStateInput; raw: unknown }>;
  /** Announced prefixes equal to or more specific than the given range. */
  prefixesWithin(range: string): Promise<string[]>;
  /** Prefixes the routing table shows the ASN originating (contracts 1.9.0; optional). */
  prefixesOriginatedBy?(asn: Asn): Promise<string[]>;
}

export interface StreamFilter {
  /** Subscribe to messages whose AS_PATH contains any of these ASNs. */
  asnsInPath: Asn[];
  /** Subscribe to these ranges including more-specifics. */
  prefixes: string[];
}

export interface StreamHandlers {
  onUpdates(updates: BgpUpdateInput[]): void | Promise<void>;
  /** The stream dropped or lagged; record a coverage gap. */
  onGap(gap: { startedAt: string; reason: string }): void | Promise<void>;
  onClose(reason: string): void | Promise<void>;
}

export interface StreamSubscription {
  close(): Promise<void>;
}

/** Streaming BGP source. */
export interface BgpStreamProvider {
  readonly key: string;
  subscribe(filter: StreamFilter, handlers: StreamHandlers): Promise<StreamSubscription>;
  /** Parse one raw stream message (used for replay tests and by subscribe). */
  parseMessage(raw: unknown, context: { regionIdForPrefix(prefix: string): string | null }): BgpUpdateInput[];
}

/** Either kind of BGP provider. */
export type BgpProvider = BgpPollProvider | BgpStreamProvider;
