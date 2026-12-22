import { FIVE_MIN_MAX_DAYS, RAW_MAX_HOURS } from './resolution';

/**
 * Plain-language definitions for the terms of art the UI shows. One place, so a tooltip, a
 * legend and the report always explain a term the same way.
 */
export const GLOSSARY = {
  window: 'The maintenance window in which this region announces its prefixes from the new ASN.',
  regionAsn: 'The ASN being introduced for this region. Seeing it in an AS_PATH means routes have moved to it.',
  origin: 'The last AS in an AS_PATH: the network that announces the prefix to the internet.',
  peerShare: 'Share of route collector peers whose best path ends at this origin ASN. 100% means every peer sees it.',
  collectors: 'Route collectors (RIPE RIS, Route Views) that currently see a route for the prefix. A drop means reduced visibility.',
  updates: 'BGP announcements and withdrawals seen for the prefix per time bucket. Bursts mark routing churn.',
  flipTime: 'The first poll in which the region ASN appears in any AS_PATH for the prefix.',
  fullVisibility: 'The first poll in which every observing peer sees the region ASN as origin.',
  timeToFullVisibility: 'Minutes from flip time to full visibility: how long the internet took to converge.',
  firstSeen: 'When the region ASN was first seen in any AS_PATH for this region’s prefixes.',
  moas: 'Multiple origin AS: more than one ASN announces the same prefix at the same time. Expected briefly during a migration.',
  asPathShift: 'The networks a probe’s traffic crosses changed (a different sequence of ASNs).',
  onNewAsn:
    'On new ASN: the latest AS path shift moved this pair to a path that crosses the region ASN. This is the migration working as intended.',
  shiftedElsewhere:
    'Shifted elsewhere: the latest AS path shift moved this pair to a path whose networks are known and do not include the region ASN. Worth a look, not a fault by itself.',
  shiftedPending:
    'Shifted, networks pending: the latest AS path shift moved this pair to a new path, but its hops have not been matched to networks yet. It may well be on the new ASN; check again once the networks are filled in. Not a fault by itself.',
  path: 'A distinct sequence of networks (AS path) seen by the probes. Each gets a short name, P1, P2 and so on.',
  loadBalanced: 'The probe alternated between two paths sample by sample. Usually ECMP load balancing, not a real route change.',
  unresolved: 'Hops that did not answer the probe. Usually the cloud provider’s internal network; not counted as loss.',
  ttl: 'Hop number: how many routers away from the probe this address is.',
  learning: 'The target is new. Samples are collected but no events are raised until it has a baseline.',
  resolution: `How finely samples are bucketed: raw (every sample) up to ${RAW_MAX_HOURS} h, 5-minute buckets up to ${FIVE_MIN_MAX_DAYS} days, hourly beyond.`,
  peakLoss: 'Highest packet loss seen by any affected source during the incident.',
  impact: 'Whether any probe saw loss, extra latency or failed to reach the target during the incident.',
  sankey: 'Each band is a set of AS_PATHs seen by route collectors. Left is the collector’s peer, right is the origin.',
} as const;

export type GlossaryTerm = keyof typeof GLOSSARY;
