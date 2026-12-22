import type { IncidentSummary } from '@routemon/contracts';

/**
 * Grounding check for narrator output. Every number (digits or words), ASN, prefix, address,
 * date and time in the text must appear in the input, and the prompt's style rules must hold.
 * Detection never depends on this; it only decides whether a model's text is stored or
 * replaced by the template sentence.
 *
 * The check is lexical, not semantic. It proves that each number, ASN, prefix and time the
 * text names is somewhere in the input; it does not prove the text attaches it to the right
 * field ("Metro A lasted 4 minutes" passes when any duration is 4). Percentages are the one
 * field-aware case: they must match a loss percentage or a peer share. Causal wording is
 * rejected outright, since the input never states a cause.
 *
 * Facts are taken from the input's leaves:
 *  - string leaves (ids, names, metros, event types, timestamps) may be copied verbatim;
 *  - numbers: every numeric leaf and the length of each list;
 *  - percentages: loss-percentage leaves (keys ending in Pct) exactly, and 0..1 shares times
 *    100 within 0.5 (so a rounded share passes);
 *  - ASNs: the region ASN and the origins;
 *  - prefixes: the summary's prefixes;
 *  - times and dates: those of every timestamp leaf (HH:MM, HH:MM:SS, YYYY-MM-DD, the year,
 *    and the month and year).
 */

export interface Facts {
  strings: string[];
  numbers: number[];
  /** Values of loss-percentage leaves; a percentage must equal one. */
  lossPercents: number[];
  /** Shares as percentages (share × 100); a percentage may round one by up to 0.5. */
  sharePercents: number[];
  years: Set<number>;
  /** "YYYY-MM" of every input instant. */
  months: Set<string>;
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
/** Causal wording: the input never states a cause, so the text must not either. */
const CAUSE = /\b(?:caused by|due to|because|as a result of|owing to|resulting from|result of|led to|leading to|triggered by|attributed to)\b/i;
const PERCENT_KEY = /Pct$/;
/** Allowed gap between a written percentage and a share × 100. */
const SHARE_ROUNDING = 0.5;
const pad = (n: number) => String(n).padStart(2, '0');

/** Facts of any JSON value; the walker the incident and report checks share. */
export function factsOf(input: unknown, extra: { asns?: number[]; prefixes?: string[]; ratioPaths?: string[] } = {}): Facts {
  const facts: Facts = { strings: [], numbers: [], lossPercents: [], sharePercents: [], years: new Set(), months: new Set(), asns: new Set(extra.asns ?? []), prefixes: new Set((extra.prefixes ?? []).map((p) => p.toLowerCase())), instants: new Set(), dates: new Set(), times: new Set() };
  const ratios = new Set(extra.ratioPaths ?? []);
  const strings = new Set<string>();
  const walk = (v: unknown, path: string) => {
    if (typeof v === 'number') {
      facts.numbers.push(v);
      if (ratios.has(path)) facts.sharePercents.push(v * 100);
      if (PERCENT_KEY.test(path.slice(path.lastIndexOf('.') + 1))) facts.lossPercents.push(v);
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
  facts.years.add(d.getUTCFullYear());
  facts.months.add(`${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`);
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

/** maxChars comes from settings (ai.narrator.max_chars). */
export const incidentRules = (summary: IncidentSummary, maxChars: number): GroundingRules => ({
  maxSentences: 3,
  maxChars,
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
  if (/[<>]/.test(t)) problems.push('contains < or >');
  const cause = CAUSE.exec(t);
  if (cause) problems.push(`states a cause ("${cause[0]}")`);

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
  // "January 2027".
  take(new RegExp(`\\b${month},?\\s+(\\d{4})\\b`, 'gi'), (m) => (facts.months.has(`${m[2]}-${pad(monthOf(m[1]!))}`) ? null : `month ${m[0]} not in input`));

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

  // 7. Numbers written as words ("seven", "twenty-one", "a dozen", "twice"), as percentages too.
  take(NUMBER_WORDS, (m) => {
    const words = m[1]!;
    if (VAGUE.test(words)) return `vague count "${words}"`;
    const n = parseNumberWords(words);
    if (n === null) return `number "${words}" not understood`;
    if (m[2] !== undefined) return percentProblem(facts, n, m[0]);
    if (n === 0.5) return facts.numbers.some((x) => close(x, 0.5)) || percentProblem(facts, 50, m[0]) === null ? null : `number "${words}" not in input`;
    return facts.numbers.some((x) => close(x, n)) ? null : `number "${words}" not in input`;
  });

  // 8. Percentages: only loss percentages and peer shares.
  take(/(\d+(?:\.\d+)?)\s?(?:%|percent\b|per cent\b)/gi, (m) => percentProblem(facts, Number(m[1]), m[0]));

  // 9. A year of an input date.
  take(/\b\d{4}\b/g, (m) => (facts.years.has(Number(m[0])) || facts.numbers.some((x) => close(x, Number(m[0]))) ? null : `number ${m[0]} not in input`));

  // 10. Any other number.
  take(/\d+(?:\.\d+)?/g, (m) => {
    const n = Number(m[0]);
    return facts.numbers.some((x) => close(x, n)) ? null : `number ${m[0]} not in input`;
  });

  return { ok: problems.length === 0, problems };
}

function percentProblem(facts: Facts, n: number, text: string): string | null {
  if (facts.lossPercents.some((x) => close(x, n))) return null;
  if (facts.sharePercents.some((x) => Math.abs(x - n) <= SHARE_ROUNDING + 1e-9)) return null;
  return `percentage ${text} not a loss percentage or share in input`;
}

/* ----- numbers written as words ----- */

const UNITS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];
const SCALES: Record<string, number> = { hundred: 100, thousand: 1_000, million: 1_000_000 };
/** Ordinals; "first" and "second" are left out, as they mostly mean "earliest" and the unit. */
const ORDINALS: Record<string, number> = {
  third: 3, fourth: 4, fifth: 5, sixth: 6, seventh: 7, eighth: 8, ninth: 9, tenth: 10, eleventh: 11, twelfth: 12, thirteenth: 13,
  fourteenth: 14, fifteenth: 15, sixteenth: 16, seventeenth: 17, eighteenth: 18, nineteenth: 19, twentieth: 20, thirtieth: 30,
  fortieth: 40, fiftieth: 50, sixtieth: 60, seventieth: 70, eightieth: 80, ninetieth: 90, hundredth: 100, thousandth: 1_000,
};
const SPECIAL: Record<string, number> = { dozen: 12, twice: 2, thrice: 3, couple: 2, pair: 2, half: 0.5, single: 1 };
/** Plural scales say "many" without a number: rejected. */
const VAGUE = /^(?:dozens|hundreds|thousands|millions)$/i;

const WORD = [...UNITS, ...TENS.filter(Boolean), ...Object.keys(SCALES), ...Object.keys(ORDINALS), ...Object.keys(SPECIAL), 'dozens', 'hundreds', 'thousands', 'millions']
  .sort((a, b) => b.length - a.length)
  .join('|');
/** A run of number words joined by spaces or hyphens, and an optional percent sign. */
const NUMBER_WORDS = new RegExp(`\\b((?:${WORD})(?:[\\s-]+(?:${WORD}))*)\\b(\\s?%|\\s+percent\\b|\\s+per cent\\b)?`, 'gi');

/** "twenty-one" → 21, "two hundred" → 200, "a dozen" → 12. Null when the words make no number. */
export function parseNumberWords(text: string): number | null {
  const words = text.toLowerCase().split(/[\s-]+/).filter(Boolean);
  if (words.length === 1 && words[0]! in SPECIAL) return SPECIAL[words[0]!]!;
  let total = 0;
  let current = 0;
  let any = false;
  for (const w of words) {
    const unit = UNITS.indexOf(w);
    const ten = TENS.indexOf(w);
    if (unit >= 0) current += unit;
    else if (ten >= 2) current += ten * 10;
    else if (w in ORDINALS) {
      const v = ORDINALS[w]!;
      if (v >= 100) current = (current || 1) * v;
      else current += v;
    } else if (w in SCALES) {
      const v = SCALES[w]!;
      if (v === 100) current = (current || 1) * 100;
      else {
        total += (current || 1) * v;
        current = 0;
      }
    } else return null;
    any = true;
  }
  return any ? total + current : null;
}

const monthOf = (name: string) => MONTHS.findIndex((x) => x.startsWith(name.toLowerCase().replace('.', '').slice(0, 3))) + 1;

/** A timestamp written to the minute is grounded when an input instant falls in that minute. */
function matchesMinute(facts: Facts, t: number): boolean {
  if (Number.isNaN(t)) return false;
  for (const x of facts.instants) if (Math.floor(x / 60_000) === Math.floor(t / 60_000)) return true;
  return false;
}

function dateProblem(facts: Facts, text: string, day: number, monthName: string, year: string | undefined): string | null {
  const m = monthOf(monthName);
  for (const d of facts.dates) {
    const [y, mm, dd] = d.split('-').map(Number) as [number, number, number];
    if (mm === m && dd === day && (year === undefined || Number(year) === y)) return null;
  }
  return `date ${text} not in input`;
}
