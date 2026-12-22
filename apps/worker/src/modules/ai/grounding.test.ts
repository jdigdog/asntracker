import type { IncidentSummary } from '@routemon/contracts';
import { loadScenario } from '@routemon/contracts/fixtures';
import { describe, expect, it } from 'vitest';
import { checkGrounding, incidentFacts, incidentRules, sentenceCount } from './grounding';
import { templateNarrative } from './template';
import { CORRUPTED_REPLY, GOOD_REPLIES, withTestId } from './testing';

const expectedIncidents = (loadScenario().expectedIncidents as unknown as { incidents: { summary: IncidentSummary }[] }).incidents;
const summaryOf = (i: number) => withTestId(expectedIncidents[i]!.summary, i);

const check = (text: string, s: IncidentSummary) => checkGrounding(text, incidentFacts(s), incidentRules(s));

/** A summary with no data-plane impact, derived from the first fixture incident. */
const quiet: IncidentSummary = {
  ...summaryOf(0),
  sourcesAffected: [{ ...summaryOf(0).sourcesAffected[1]! }],
  peakLossPct: 0,
  eventCounts: { ORIGIN_CHANGE: 1, AS_PATH_SHIFT: 1 },
  impactObserved: false,
};

describe('grounding check', () => {
  it('passes the plausible reply for every fixture incident', () => {
    expectedIncidents.forEach((_, i) => {
      expect(check(GOOD_REPLIES[i]!, summaryOf(i)), `incident ${i}`).toEqual({ ok: true, problems: [] });
    });
  });

  it('passes the template narrative of every fixture incident and of a no-impact incident', () => {
    for (const s of [...expectedIncidents.map((_, i) => summaryOf(i)), quiet]) {
      const text = templateNarrative(s);
      expect(check(text, s), text).toEqual({ ok: true, problems: [] });
      expect(sentenceCount(text)).toBeLessThanOrEqual(3);
    }
    expect(templateNarrative(quiet)).toMatch(/No impact observed\./);
  });

  it('catches the corrupted reply: invented time, ASN, prefix and number', () => {
    const r = check(CORRUPTED_REPLY, summaryOf(0));
    expect(r.ok).toBe(false);
    expect(r.problems).toEqual(expect.arrayContaining(['time 17:05 not in input', 'ASN 64999 not in input', 'prefix 198.51.100.0/24 not in input', 'number 7 not in input']));
  });

  it.each([
    ['an invented duration', 'The incident in Region A lasted 15 minutes.', 'number 15 not in input'],
    ['an invented loss figure', 'Metro A saw 40% loss.', 'number 40 not in input'],
    ['an invented date', 'On 2027-01-10 the origin changed.', 'date 2027-01-10 not in input'],
    ['an invented month-name date', 'On 10 January 2027 the origin changed.', 'date 10 January 2027 not in input'],
    ['an invented timestamp', 'The change began at 2027-01-09T17:04:00Z.', 'timestamp 2027-01-09T17:04:00Z not in input'],
    ['an address', 'Traffic to 192.0.2.10 was lost.', 'address 192.0.2.10 not in input'],
    ['an IPv6 prefix', 'The origin of 2001:db8::/32 changed.', 'prefix 2001:db8::/32 not in input'],
    ['a time without UTC', 'The origin changed at 17:03.', 'times not marked UTC'],
    ['another time zone', 'The origin changed at 17:03 UTC, 18:03 CET.', 'time zone other than UTC'],
    ['four sentences', 'One. Two. Three. Four.', '4 sentences, at most 3'],
    ['a false no-impact claim', 'No impact observed.', 'says "no impact observed" but impact was observed'],
    ['markdown', '**Origin changed** in Region A.', 'contains markdown'],
  ])('rejects %s', (_name, text, problem) => {
    expect(check(text, summaryOf(0)).problems).toContain(problem);
  });

  it('requires "no impact observed" when the summary shows none', () => {
    expect(check('The origin of 192.0.2.0/24 changed to AS64500 at 17:03 UTC.', quiet).problems).toContain('does not say "no impact observed"');
    expect(check('The origin of 192.0.2.0/24 changed to AS64500 at 17:03 UTC. No impact observed.', quiet).ok).toBe(true);
  });

  it('accepts facts written in other grounded forms', () => {
    const s = summaryOf(0);
    for (const text of [
      'On 9 January 2027 at 17:03:00 UTC the origin changed.',
      'On January 9, 2027 the origin changed; it closed at 2027-01-09T17:16:30Z.',
      'Peer visibility went from 0% to 100% for AS 64500.',
      'Metro A, Metro B and Metro C shifted path; 3 sources were affected across 1 prefix.',
      'The window ran 17:00 to 19:00 UTC; 4 path shifts and 1 loss event were seen.',
    ]) {
      expect(check(text, s), text).toEqual({ ok: true, problems: [] });
    }
  });

  it('treats verbatim identifiers as grounded', () => {
    const s = summaryOf(1);
    expect(check(`incident ${s.incidentId}`, s).ok).toBe(true);
  });

  it('does not read "as" in prose as an ASN', () => {
    expect(check('Metro A saw loss as 4 minutes passed.', summaryOf(0)).ok).toBe(true);
  });
});
