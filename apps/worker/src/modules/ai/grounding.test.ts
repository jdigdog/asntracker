import type { IncidentSummary } from '@routemon/contracts';
import { loadScenario } from '@routemon/contracts/fixtures';
import { describe, expect, it } from 'vitest';
import { checkGrounding, incidentFacts, incidentRules, parseNumberWords, sentenceCount } from './grounding';
import { templateNarrative } from './template';
import { CORRUPTED_REPLY, GOOD_REPLIES, withTestId } from './testing';

const expectedIncidents = (loadScenario().expectedIncidents as unknown as { incidents: { summary: IncidentSummary }[] }).incidents;
const summaryOf = (i: number) => withTestId(expectedIncidents[i]!.summary, i);

const check = (text: string, s: IncidentSummary) => checkGrounding(text, incidentFacts(s), incidentRules(s, 700));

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
    ['an invented loss figure', 'Metro A saw 40% loss.', 'percentage 40% not a loss percentage or share in input'],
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
    ['a number in words', 'Seven sources in Region A shifted path.', 'number "Seven" not in input'],
    ['a compound number in words', 'The incident lasted twenty-one minutes.', 'number "twenty-one" not in input'],
    ['an ordinal number', 'It was the fifth path shift.', 'number "fifth" not in input'],
    ['a dozen', 'A dozen probes saw loss.', 'number "dozen" not in input'],
    ['a vague count', 'Dozens of probes saw loss.', 'vague count "Dozens"'],
    ['a percentage in words', 'Metro A saw fifty percent loss.', 'percentage fifty percent not a loss percentage or share in input'],
    ['a duration written as a percentage', 'Metro A saw 4% loss.', 'percentage 4% not a loss percentage or share in input'],
    ['a count written as a percentage', 'Peer visibility reached 3 percent.', 'percentage 3 percent not a loss percentage or share in input'],
    ['a cause ("caused by")', 'Loss at Metro A was caused by the origin change.', 'states a cause ("caused by")'],
    ['a cause ("due to")', 'Metro A saw loss due to the new path.', 'states a cause ("due to")'],
    ['a cause ("because")', 'Metro A saw loss because the path shifted.', 'states a cause ("because")'],
    ['a cause ("as a result of")', 'Metro A saw loss as a result of the shift.', 'states a cause ("as a result of")'],
    ['an angle bracket', 'Metro A saw <b>loss</b>.', 'contains < or >'],
    ['a year not in the input', 'In 2026 the origin changed.', 'number 2026 not in input'],
    ['a month not in the input', 'In February 2027 the origin changed.', 'month February 2027 not in input'],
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

  it('accepts numbers in words that are in the input, and the year and month of input dates', () => {
    const s = summaryOf(0);
    for (const text of [
      'Three sources shifted path, one of them with loss for four minutes.',
      'Metro A saw peak loss of 33.3 percent.',
      'In January 2027 the origin of 192.0.2.0/24 changed; the window was in 2027.',
      'On Jan 9 the region ASN was first seen in the AS_PATH.',
    ]) {
      expect(check(text, s), text).toEqual({ ok: true, problems: [] });
    }
  });

  it('accepts a share written as a rounded percentage, within 0.5', () => {
    const s: IncidentSummary = { ...summaryOf(0), visibility: { peerShareBefore: 0.25, peerShareAfter: 0.987 } };
    expect(check('Peer visibility went from 25% to 99% for AS64500.', s)).toEqual({ ok: true, problems: [] });
    expect(check('Peer visibility went from 25% to 98.7 percent.', s).ok).toBe(true);
    expect(check('Peer visibility reached 98%.', s).problems).toEqual(['percentage 98% not a loss percentage or share in input']);
    // A loss percentage must be written as given.
    expect(check('Metro A saw 33% loss.', s).problems).toEqual(['percentage 33% not a loss percentage or share in input']);
  });

  it('parses numbers written as words', () => {
    expect(parseNumberWords('seven')).toBe(7);
    expect(parseNumberWords('twenty-one')).toBe(21);
    expect(parseNumberWords('two hundred five')).toBe(205);
    expect(parseNumberWords('three thousand')).toBe(3000);
    expect(parseNumberWords('twelfth')).toBe(12);
    expect(parseNumberWords('dozen')).toBe(12);
    expect(parseNumberWords('twice')).toBe(2);
    expect(parseNumberWords('zero')).toBe(0);
  });

  it('does not read words that contain number words as numbers', () => {
    expect(check('No one source saw none of the loss; often the first and second paths held.', summaryOf(0)).problems.filter((p) => p.startsWith('number'))).toEqual([]);
  });

  it('treats verbatim identifiers as grounded', () => {
    const s = summaryOf(1);
    expect(check(`incident ${s.incidentId}`, s).ok).toBe(true);
  });

  it('does not read "as" in prose as an ASN', () => {
    expect(check('Metro A saw loss as 4 minutes passed.', summaryOf(0)).ok).toBe(true);
  });
});
