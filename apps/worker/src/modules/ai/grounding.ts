import type { IncidentSummary } from '@routemon/contracts';

/**
 * Grounding check for narrator output. Every number, ASN, prefix, address, date and time in the
 * text must appear in the input, and the prompt's style rules must hold. Detection never
 * depends on this; it only decides whether a model's text is stored or replaced by the
 * template sentence.
 *
 * Facts are taken from the input's leaves:
 *  - string leaves (ids, names, metros, event types, timestamps) may be copied verbatim;
 *  - numbers: every numeric leaf, a 0..1 share as a percentage, and the length of each list;
 *  - ASNs: the region ASN and the origins;
 *  - prefixes: the summary's prefixes;
 *  - times and dates: those of every timestamp leaf (HH:MM, HH:MM:SS, YYYY-MM-DD).
 */

export interface Facts {
  strings: string[];
  numbers: number[];
  asns: Set<number>;
  prefixes: Set<string>;
  instants: Set<number>;
  dates: Set<string>;
  times: Set<string>;
}

export interface GroundingRules {
  maxSentences: number;
  maxChars: number;
  /** True: the text must say "no impact observed"; false: it must not; null: no rule. */
  requireNoImpact: boolean | null;
}

export interface GroundingResult {
  ok: boolean;
  problems: string[];
}

const ISO_TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const NO_IMPACT = /\bno impact (?:was )?observed\b/i;
const pad = (n: number) => String(n).padStart(2, '0');

/** Facts of any JSON value; the walker the incident and report checks share. */
export function factsOf(input: unknown, extra: { asns?: number[]; prefixes?: string[]; ratioPaths?: string[] } = {}): Facts {
  const facts: Facts = { strings: [], numbers: [], asns: new Set(extra.asns ?? []), prefixes: new Set((extra.prefixes ?? []).map((p) => p.toLowerCase())), instants: new Set(), dates: new Set(), times: new Set() };
  const ratios = new Set(extra.ratioPaths ?? []);
  const strings = new Set<string>();
  const walk = (v: unknown, path: string) => {
    if (typeof v === 'number') {
      facts.numbers.push(v);
      if (ratios.has(path)) facts.numbers.push(Math.round(v * 1000) / 10);
    } else if (typeof v === 'string') {
      if (ISO_TS.test(v)) addInstant(facts, v);
      // Verbatim copies of identifiers and names are grounded; very short strings say nothing.
      if (v.length >= 3 && !/^[\d.\s:/-]+$/.test(v)) strings.add(v);
    } else if (Array.isArray(v)) {
      facts.numbers.push(v.length);
      v.forEach((x) => walk(x, `${path}[]`));
    } else if (v && typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) walk(x, path ? `${path}.${k}` : k);
    }
  };
  walk(input, '');
  facts.strings = [...strings].sort((a, b) => b.length - a.length);
  return facts;
}

function addInstant(facts: Facts, iso: string): void {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return;
  const d = new Date(t);
  facts.instants.add(t);
  facts.dates.add(`${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`);
  facts.times.add(`${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`);
  facts.times.add(`${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`);
}

/** Facts of an incident summary: the narrator's whole input. */
export function incidentFacts(summary: IncidentSummary): Facts {
  return factsOf(summary, {
    asns: [summary.region.asn, ...summary.originsBefore, ...summary.originsAfter],
    prefixes: summary.prefixes,
    ratioPaths: ['visibility.peerShareBefore', 'visibility.peerShareAfter'],
  });
}

export const incidentRules = (summary: IncidentSummary): GroundingRules => ({
  maxSentences: 3,
  maxChars: 700,
  requireNoImpact: !summary.impactObserved,
});

/** Sentences, ignoring dots inside numbers, addresses and prefixes. */
export function sentenceCount(text: string): number {
  return text
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter((s) => /[A-Za-z0-9]/.test(s)).length;
}

const close = (a: number, b: number) => Math.abs(a - b) < 1e-9;

export function checkGrounding(text: string, facts: Facts, rules: GroundingRules): GroundingResult {
  const problems: string[] = [];
  const t = text.trim();
  if (t === '') return { ok: false, problems: ['empty text'] };
  if (t.length > rules.maxChars) problems.push(`longer than ${rules.maxChars} characters`);
  const sentences = sentenceCount(t);
  if (sentences > rules.maxSentences) problems.push(`${sentences} sentences, at most ${rules.maxSentences}`);
  if (rules.requireNoImpact === true && !NO_IMPACT.test(t)) problems.push('does not say "no impact observed"');
  if (rules.requireNoImpact === false && NO_IMPACT.test(t)) problems.push('says "no impact observed" but impact was observed');
  if (/[*#`]|^\s*[-•]/m.test(t)) problems.push('contains markdown');

  let rest = t;
  const take = (re: RegExp, check: (m: RegExpExecArray) => string | null) => {
    rest = rest.replace(re, (...args) => {
      const m = args.slice(0, -2) as unknown as RegExpExecArray;
      const problem = check(m);
      if (problem) problems.push(problem);
      return ' ';
    });
  };

  // 1. Verbatim copies of input strings (ids, names, timestamps).
  for (const s of facts.strings) rest = rest.split(s).join(' ');

  // 2. Full timestamps.
  take(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?/g, (m) => {
    const iso = m[0].replace(' ', 'T');
    const t2 = Date.parse(/Z|[+-]\d{2}:?\d{2}$/.test(iso) ? iso : `${iso}Z`);
    const toMinute = !/\d{2}:\d{2}:\d{2}/.test(m[0]);
    return facts.instants.has(t2) || (toMinute && matchesMinute(facts, t2)) ? null : `timestamp ${m[0]} not in input`;
  });

  // 3. Dates: ISO, "9 January 2027", "January 9, 2027", "9 January", "January 9".
  take(/\b(\d{4})-(\d{2})-(\d{2})\b/g, (m) => (facts.dates.has(m[0]) ? null : `date ${m[0]} not in input`));
  const month = `(${MONTHS.join('|')}|${MONTHS.map((x) => x.slice(0, 3)).join('|')})\\.?`;
  take(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+${month}(?:,?\\s+(\\d{4}))?\\b`, 'gi'), (m) => dateProblem(facts, m[0], Number(m[1]), m[2]!, m[3]));
  take(new RegExp(`\\b${month}\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?\\b`, 'gi'), (m) => dateProblem(facts, m[0], Number(m[2]), m[1]!, m[3]));

  // 4. Prefixes and bare addresses.
  take(/\b\d{1,3}(?:\.\d{1,3}){3}\/\d{1,3}\b/g, (m) => (facts.prefixes.has(m[0]) ? null : `prefix ${m[0]} not in input`));
  take(/(?<![\w:])(?:[0-9a-f]{1,4}:){1,7}(?::|[0-9a-f]{1,4})?(?::[0-9a-f]{1,4})*\/\d{1,3}\b/gi, (m) =>
    facts.prefixes.has(m[0].toLowerCase()) ? null : `prefix ${m[0]} not in input`,
  );
  take(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, (m) => `address ${m[0]} not in input`);

  // 5. ASNs.
  take(/\bASN?\s?(\d+)\b/g, (m) => (facts.asns.has(Number(m[1])) ? null : `ASN ${m[1]} not in input`));

  // 6. Times, which must be UTC.
  let sawTime = false;
  take(/\b(\d{1,2}):(\d{2})(?::(\d{2}))?\b/g, (m) => {
    sawTime = true;
    const hm = `${pad(Number(m[1]))}:${m[2]}`;
    const key = m[3] === undefined ? hm : `${hm}:${m[3]}`;
    return facts.times.has(key) ? null : `time ${m[0]} not in input`;
  });
  if (sawTime && !/\bUTC\b/.test(t)) problems.push('times not marked UTC');
  if (/\b(?:CET|CEST|EST|EDT|PST|PDT|BST|IST|JST|AEST|local time)\b/.test(t)) problems.push('time zone other than UTC');

  // 7. Any other number.
  take(/\d+(?:\.\d+)?/g, (m) => {
    const n = Number(m[0]);
    return facts.numbers.some((x) => close(x, n)) ? null : `number ${m[0]} not in input`;
  });

  return { ok: problems.length === 0, problems };
}

/** A timestamp written to the minute is grounded when an input instant falls in that minute. */
function matchesMinute(facts: Facts, t: number): boolean {
  if (Number.isNaN(t)) return false;
  for (const x of facts.instants) if (Math.floor(x / 60_000) === Math.floor(t / 60_000)) return true;
  return false;
}

function dateProblem(facts: Facts, text: string, day: number, monthName: string, year: string | undefined): string | null {
  const m = MONTHS.findIndex((x) => x.startsWith(monthName.toLowerCase().replace('.', '').slice(0, 3))) + 1;
  for (const d of facts.dates) {
    const [y, mm, dd] = d.split('-').map(Number) as [number, number, number];
    if (mm === m && dd === day && (year === undefined || Number(year) === y)) return null;
  }
  return `date ${text} not in input`;
}
