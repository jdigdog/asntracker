import type { EventType, Incident } from '@routemon/contracts';
import { fmtDuration, fmtTime } from '../../lib/time';
import { EVENT_LABEL } from '../timeline/model';

/** Most user-visible first: what a reader most needs to hear about an incident. */
const PRIORITY: EventType[] = ['UNREACHABLE', 'LOSS', 'LATENCY', 'ORIGIN_CHANGE', 'MOAS', 'AS_PATH_SHIFT', 'IP_PATH_SHIFT', 'TARGET_CHANGED'];

/** "Origin change" becomes "origin change"; "AS path shift" keeps its acronym. */
const lowerFirst = (s: string) => (/^[A-Z][a-z]/.test(s) ? s[0]!.toLowerCase() + s.slice(1) : s);

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * A one-line headline for an incident, e.g. "Unreachable from 1 source, with AS path shift,
 * 10 min". Built from the structured summary only, so it is never more than the facts say.
 */
export function incidentHeadline(i: Incident): string {
  const s = i.summary;
  if (!s) return `In progress since ${fmtTime(i.openedAt)}`;
  const types = PRIORITY.filter((t) => (s.eventCounts[t] ?? 0) > 0);
  const top = types[0];
  if (!top) return `No events, ${fmtDuration(s.durationMinutes)}`;
  const n = s.sourcesAffected.filter((a) => a.eventTypes.includes(top)).length;
  const where = n > 0 ? ` from ${plural(n, 'source')}` : '';
  const rest = types.slice(1, 3).map((t) => lowerFirst(EVENT_LABEL[t]));
  const more = types.length > 3 ? ` and ${types.length - 3} more` : '';
  return `${EVENT_LABEL[top]}${where}${rest.length ? `, with ${rest.join(', ')}${more}` : ''}, ${fmtDuration(s.durationMinutes)}`;
}
