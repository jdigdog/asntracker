import type { AffectedSource, EventType, IncidentSummary } from '@routemon/contracts';
import { asn, list, num, sameSet, utcSpan, utcTime } from './format';

/**
 * The template narrative: built only from the summary, so it passes the grounding check by
 * construction. Stored when the model's text fails the check twice, and used in reports for
 * incidents without a narrative.
 */

const IMPACT_TYPES: readonly EventType[] = ['LOSS', 'LATENCY', 'UNREACHABLE'];

export const impactedSources = (s: IncidentSummary): AffectedSource[] => s.sourcesAffected.filter((a) => a.eventTypes.some((t) => IMPACT_TYPES.includes(t)));

export function templateNarrative(s: IncidentSummary): string {
  const sentences: string[] = [];
  sentences.push(`Incident in ${s.region.name} (${asn(s.region.asn)}) from ${utcSpan(s.openedAt, s.closedAt)}, lasting ${num(s.durationMinutes)} minutes.`);

  const prefixes = list(s.prefixes, 3, 'other prefixes');
  const origins = (xs: number[]) => list(xs.map(asn));
  if (s.prefixes.length > 0 && s.originsBefore.length > 0 && s.originsAfter.length > 0 && !sameSet(s.originsBefore, s.originsAfter)) {
    const seen = s.campaignAsnFirstSeenAt ? `, with the region ASN first seen in the AS_PATH at ${utcTime(s.campaignAsnFirstSeenAt)}` : '';
    sentences.push(`The origin of ${prefixes} changed from ${origins(s.originsBefore)} to ${origins(s.originsAfter)}${seen}.`);
  } else if (s.prefixes.length > 0 && s.originsAfter.length > 0) {
    sentences.push(`The origin of ${prefixes} stayed ${origins(s.originsAfter)}.`);
  } else if (s.sourcesAffected.length > 0) {
    sentences.push(`Path changes were seen from ${list(s.sourcesAffected.map((a) => a.metro), 3, 'other sources')}.`);
  }

  const impacted = impactedSources(s);
  if (!s.impactObserved) {
    sentences.push('No impact observed.');
  } else if (impacted.length > 0) {
    const peak = s.peakLossPct !== null && s.peakLossPct > 0 ? `, with peak loss of ${num(s.peakLossPct)}%` : '';
    sentences.push(`Impact was observed from ${list(impacted.map((a) => a.metro), 3, 'other sources')}${peak}.`);
  } else {
    sentences.push('Impact was observed on the data plane.');
  }
  return sentences.join(' ');
}
