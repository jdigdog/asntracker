/**
 * Time helpers. Stored timestamps keep the format they arrived in (with or without
 * milliseconds), and repositories compare them as text. These helpers build range bounds that
 * stay correct for both forms.
 */

export const MINUTE_MS = 60_000;

export const ms = (iso: string) => Date.parse(iso);

/** ISO without milliseconds when they are zero, e.g. 2027-01-09T17:16:30Z. */
export function isoSeconds(t: number): string {
  return new Date(t).toISOString().replace('.000Z', 'Z');
}

/**
 * Inclusive lower bound for a text range. The millisecond form sorts before the
 * whole-second form of the same instant ('.' < 'Z'), so both stored forms are included.
 */
export function lowerBound(t: number): string {
  return new Date(t).toISOString();
}

/**
 * Inclusive upper bound for a text range: the whole-second form sorts after every
 * millisecond form within that second.
 */
export function upperBound(t: number): string {
  return new Date(Math.floor(t / 1000) * 1000).toISOString().replace('.000Z', 'Z');
}

/** Strict "before t" bound for repositories that compare with `<`. */
export function strictlyBefore(t: number): string {
  return new Date(t).toISOString();
}

/** "At or before t" bound for repositories that compare with `<`. */
export function atOrBefore(t: number): string {
  return new Date(Math.floor(t / 1000) * 1000 + 1000).toISOString();
}

/** Far bounds for open-ended ranges. */
export const DISTANT_PAST = '1970-01-01T00:00:00.000Z';
export const DISTANT_FUTURE = '9999-12-31T23:59:59Z';

/**
 * Inclusive lower bound that leaves out everything in the second containing t (both stored
 * forms), i.e. "later than t" at whole-second resolution.
 */
export function strictlyAfterSecond(t: number): string {
  return new Date(Math.floor(t / 1000) * 1000 + 1000).toISOString();
}
